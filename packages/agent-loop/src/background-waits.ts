import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/room'
import { ThreadWatch } from '@harness/contracts/thread-watch'
import type { WatchOutcome } from '@harness/contracts/thread-watch'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient, Statement } from 'effect/sql'

import { wakeDecision } from './outcome-wakes.ts'
import {
  derivedNamesSql,
  hasRequestWait,
  insertedField as field,
  peerNamesSql,
} from './request-waits.ts'
import {
  lifecycleEvent,
  participantKey,
  receiptEvent,
  savedReceipt,
} from './thread-event-filters.ts'

const table = 'background_waits'

const tableSql = `CREATE TABLE ${table} (
  thread_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  input_id TEXT,
  watch TEXT,
  PRIMARY KEY (thread_id, id)
) STRICT, WITHOUT ROWID`

const continuations = 'background_wait_continuations'

const continuationsSql = `CREATE TABLE ${continuations} (
  thread_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  admitted INTEGER,
  queued INTEGER,
  PRIMARY KEY (thread_id, id, run_id)
) STRICT, WITHOUT ROWID`

const pendingSql = `CREATE INDEX ${continuations}_pending ON ${continuations} (thread_id)
  WHERE admitted IS NULL`

const releaseSql = `CREATE TRIGGER ${continuations}_release AFTER DELETE ON ${table}
  BEGIN
    DELETE FROM ${continuations}
    WHERE thread_id = OLD.thread_id AND id = OLD.id AND run_id = OLD.run_id AND admitted IS NULL;
  END`

const forgetSql = `CREATE TRIGGER ${continuations}_forget AFTER DELETE ON thread_events
  WHEN CASE WHEN json_valid(OLD.payload) THEN json_type(OLD.payload, '$.waits') = 'array' END
  BEGIN
    DELETE FROM ${continuations}
    WHERE thread_id = OLD.thread_id AND run_id = json_extract(OLD.payload, '$.runId')
      AND id IN (SELECT json_extract(value, '$.id') FROM json_each(OLD.payload, '$.waits'));
  END`

const when = (tag: string) => `${field('_tag')} = '${tag}'`

const resume = `${field('background.completion')} = 'resume'`

const hasWait = `EXISTS (SELECT 1 FROM ${table} WHERE thread_id = NEW.thread_id)`

const pending = `${continuations} INDEXED BY ${continuations}_pending`

const hasHeld = `EXISTS (SELECT 1 FROM ${pending} WHERE thread_id = NEW.thread_id AND admitted IS NULL)`

const recordAdmission = `INSERT INTO ${continuations} (thread_id, id, run_id, admitted, queued)
    SELECT thread_id, id, run_id, NEW.sequence, CASE WHEN receipt.reports IS NOT NULL THEN receipt.sequence END
    FROM ${pending} LEFT JOIN (
      SELECT sequence, json_type(payload, '$.origin') AS origin,
        json_extract(payload, '$.background') AS reports
      FROM thread_events INDEXED BY thread_events_input_receipt
      WHERE ${when('InputAccepted')} AND thread_id = NEW.thread_id AND ${savedReceipt}
        AND json_extract(payload, '$.inputId') = ${field('inputId')}
        AND json_extract(payload, '$._tag') = 'InputQueued' AND sequence < NEW.sequence
      ORDER BY sequence LIMIT 1
    ) receipt ON 1
    WHERE ${field('_tag')} IN ('InputAccepted', 'QuestionAnswered')
      AND thread_id = NEW.thread_id AND admitted IS NULL
      AND ((receipt.origin IS NULL AND receipt.reports IS NULL)
        OR id IN (SELECT json_extract(value, '$.id') FROM json_each(receipt.reports)))
    ON CONFLICT DO UPDATE SET admitted = excluded.admitted, queued = excluded.queued;`

const triggerSql = `CREATE TRIGGER ${table}_track AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN
    CASE ${field('_tag')}
      WHEN 'CommandSessionOpened' THEN ${resume}
      WHEN 'InputQueued' THEN json_type(NEW.payload, '$.background') IS NOT NULL
      WHEN 'InputAccepted' THEN ${hasWait} OR ${hasHeld}
      WHEN 'QuestionAnswered' THEN ${hasHeld}
      WHEN 'InputWithdrawn' THEN ${hasWait}
      WHEN 'RunEnded' THEN ${hasWait} OR json_type(NEW.payload, '$.waits') = 'array'
      WHEN 'RunCancelled' THEN ${hasWait}
      WHEN 'CommandSessionClosed' THEN ${hasWait}
    END
  END
  BEGIN
    INSERT OR IGNORE INTO ${continuations} (thread_id, id, run_id)
      SELECT NEW.thread_id, json_extract(value, '$.id'), ${field('runId')}
      FROM json_each(NEW.payload, '$.waits')
      WHERE ${when('RunEnded')} AND json_type(NEW.payload, '$.failure') IS NULL
        AND json_extract(value, '$.runId') = ${field('runId')};
    ${recordAdmission}
    INSERT OR IGNORE INTO ${table} (thread_id, id, run_id, name)
      SELECT NEW.thread_id, ${field('sessionId')}, ${field('runId')}, ${field('background.name')}
      WHERE ${when('CommandSessionOpened')} AND ${resume};
    UPDATE ${table} SET input_id = ${field('inputId')}
      WHERE ${when('InputQueued')} AND thread_id = NEW.thread_id AND id IN (
        SELECT json_extract(value, '$.id') FROM json_each(NEW.payload, '$.background')
      );
    UPDATE ${table} SET ready = 1
      WHERE ${when('RunEnded')} AND json_type(NEW.payload, '$.failure') IS NULL
        AND thread_id = NEW.thread_id AND run_id = ${field('runId')} AND ready = 0;
    DELETE FROM ${table} WHERE thread_id = NEW.thread_id AND CASE ${field('_tag')}
      WHEN 'CommandSessionClosed' THEN id = ${field('sessionId')} AND input_id IS NULL
        AND (${field('reason')} = 'Lost' OR ${field('background.status')} = 'stopped')
      WHEN 'InputAccepted' THEN input_id = ${field('inputId')}
      WHEN 'InputWithdrawn' THEN input_id = ${field('inputId')}
      WHEN 'RunCancelled' THEN run_id = ${field('runId')} AND ready = 0
      WHEN 'RunEnded' THEN run_id = ${field('runId')} AND ready = 0
    END;
  END`

const definitions = [
  { kind: 'TABLE', name: table, definition: tableSql },
  { kind: 'TABLE', name: continuations, definition: continuationsSql },
  { kind: 'INDEX', name: `${continuations}_pending`, definition: pendingSql },
  { kind: 'TRIGGER', name: `${continuations}_release`, definition: releaseSql },
  { kind: 'TRIGGER', name: `${continuations}_forget`, definition: forgetSql },
  { kind: 'TRIGGER', name: `${table}_track`, definition: triggerSql },
]

const savedDefinitions = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly definition: string }>`
      SELECT sql AS definition FROM sqlite_schema WHERE name IN ${sql.in(definitions.map(({ name }) => name))}
    `,
    (rows) => new Set(rows.map(({ definition }) => definition)),
  )

export const backgroundWaitsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(savedDefinitions(sql), (saved) =>
    definitions.every(({ definition }) => saved.has(definition)),
  )

const savedHolds = (sql: SqlClient.SqlClient) => sql`
  directed AS MATERIALIZED (
    SELECT thread_id, MIN(sequence) AS first FROM thread_events INDEXED BY thread_events_conversation
    WHERE ${participantKey(sql)} IS NOT NULL AND json_extract(payload, '$._tag') = 'InputQueued'
    GROUP BY thread_id
  ), held AS MATERIALIZED (
    SELECT e.thread_id, json_extract(w.value, '$.id') AS id, json_extract(w.value, '$.runId') AS run_id,
      MIN(e.sequence) FILTER (WHERE json_extract(w.value, '$.runId') = json_extract(e.payload, '$.runId')) AS started,
      MAX(e.sequence) AS confirmed
    FROM directed d CROSS JOIN thread_events e INDEXED BY thread_events_lifecycle
    CROSS JOIN json_each(e.payload, '$.waits') w
    WHERE e.thread_id = d.thread_id AND e.sequence > d.first AND ${lifecycleEvent(sql, sql`e.payload`)}
      AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$._tag') = 'RunEnded'
        AND json_type(e.payload, '$.failure') IS NULL END
    GROUP BY 1, 2, 3 HAVING started IS NOT NULL
  )
`

const savedAdmissions = (sql: SqlClient.SqlClient) => sql`
  changes AS MATERIALIZED (
    SELECT e.thread_id, e.sequence,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') END AS tag,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$.inputId') END AS input_id,
      CASE WHEN json_valid(payload) THEN json_extract(payload, '$.sessionId') END AS session_id
    FROM (SELECT thread_id, MIN(started) AS first FROM held GROUP BY thread_id) h
    CROSS JOIN thread_events e
    WHERE e.thread_id = h.thread_id AND e.sequence > h.first AND CASE WHEN json_valid(payload) THEN
      json_extract(payload, '$._tag') IN ('InputAccepted', 'InputWithdrawn', 'QuestionAnswered') OR
      (json_extract(payload, '$._tag') = 'CommandSessionClosed'
        AND (json_extract(payload, '$.reason') = 'Lost' OR json_extract(payload, '$.background.status') = 'stopped'))
    ELSE 1 END
  ), admissions AS MATERIALIZED (
    SELECT a.thread_id, a.sequence, tag IS 'InputWithdrawn' AS withdrawn,
      CASE WHEN tag = 'InputAccepted' AND COUNT(q.sequence) = 1 THEN q.sequence END AS queued,
      CASE WHEN COUNT(q.sequence) = 1 THEN json_extract(q.payload, '$.background') END AS reports,
      CASE WHEN COUNT(q.sequence) = 1 THEN json_type(q.payload, '$.origin') END AS origin
    FROM changes a LEFT JOIN thread_events q INDEXED BY thread_events_input_receipt
      ON q.thread_id = a.thread_id AND q.sequence < a.sequence AND ${receiptEvent(sql, sql`q.payload`)}
      AND tag IN ('InputAccepted', 'InputWithdrawn')
      AND json_extract(q.payload, '$.inputId') = a.input_id
      AND json_extract(q.payload, '$._tag') = 'InputQueued'
    WHERE tag IS NOT 'CommandSessionClosed'
    GROUP BY a.thread_id, a.sequence
  )
`

const recoverContinuations = (sql: SqlClient.SqlClient) => sql`
  INSERT OR IGNORE INTO background_wait_continuations (thread_id, id, run_id, admitted, queued)
  WITH ${savedHolds(sql)}, ${savedAdmissions(sql)}, boundaries AS (
    SELECT thread_id, id, run_id, started AS sequence, confirmed, NULL AS queued, NULL AS private
    FROM held
    UNION ALL
    SELECT thread_id, session_id, NULL, sequence, NULL, NULL, NULL
    FROM changes WHERE tag = 'CommandSessionClosed'
    UNION ALL
    SELECT thread_id, NULL, NULL, sequence, NULL, NULL, sequence FROM admissions
    WHERE NOT withdrawn AND reports IS NULL AND origin IS NULL
    UNION ALL
    SELECT thread_id, json_extract(value, '$.id'), NULL, sequence, NULL, queued, NULL
    FROM admissions CROSS JOIN json_each(reports)
  ), interruptions AS (
    SELECT *, MIN(private) OVER (PARTITION BY thread_id ORDER BY sequence DESC) AS interruption
    FROM boundaries
  ), following AS (
    SELECT *, LEAD(sequence) OVER later AS next, LEAD(queued) OVER later AS receipt,
      LEAD(run_id) OVER later AS replacement
    FROM interruptions WHERE id IS NOT NULL
    WINDOW later AS (PARTITION BY thread_id, id ORDER BY sequence)
  ), proven AS (
    SELECT f.*, w.id IS NOT NULL AS live,
      CASE WHEN receipt > sequence THEN next END AS resumed,
      CASE WHEN next IS NOT NULL AND replacement IS NULL THEN
        CASE WHEN interruption < next THEN interruption END
        WHEN interruption <= confirmed OR w.id IS NOT NULL THEN interruption
      END AS takeover
    FROM following f LEFT JOIN background_waits w
      ON w.thread_id = f.thread_id AND w.id = f.id AND w.run_id = f.run_id AND w.ready = 1
    WHERE f.run_id IS NOT NULL
  )
  SELECT thread_id, id, run_id, COALESCE(takeover, resumed),
    CASE WHEN takeover IS NULL AND resumed IS NOT NULL THEN receipt END
  FROM proven WHERE live OR resumed IS NOT NULL OR takeover IS NOT NULL
`

export const installBackgroundWaits = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const saved = yield* savedDefinitions(sql)

  if (!saved.has(tableSql)) {
    saved.delete(releaseSql)
  }

  if (!saved.has(continuationsSql)) {
    saved.delete(pendingSql)
  }

  for (const { kind, name, definition } of definitions) {
    if (!saved.has(definition)) {
      yield* sql.unsafe(`DROP ${kind} IF EXISTS ${name}`)

      yield* sql.unsafe(definition)
    }
  }

  if (!saved.has(continuationsSql) || !saved.has(triggerSql) || !saved.has(releaseSql)) {
    yield* sql`
      DELETE FROM background_wait_continuations INDEXED BY background_wait_continuations_pending
      WHERE admitted IS NULL
    `

    yield* recoverContinuations(sql)
  }
})

export const heldWaitsSql = (threadId: string, names = derivedNamesSql) =>
  `CASE WHEN EXISTS (SELECT 1 FROM ${table} WHERE thread_id = ${threadId} AND ready = 1)
    OR ${hasRequestWait(threadId)}
  THEN (SELECT json_group_array(name) FROM (
    SELECT held.name FROM (${wakeDecision(threadId)}) decision CROSS JOIN (
      SELECT name, 0 AS outcome FROM ${table} WHERE thread_id = ${threadId} AND ready = 1
      UNION ALL SELECT name, 1 FROM (${names(threadId)})
    ) held
    WHERE CASE held.outcome WHEN 1 THEN decision.outcomes ELSE decision.waits END
    ORDER BY held.name
  ) HAVING COUNT(*) > 0) END`

export const heldRoomWaitSql = (threadId: string) => `CASE WHEN EXISTS (
  SELECT 1 FROM background_waits
  WHERE thread_id = ${threadId} AND ready = 1 AND input_id IS NULL
    AND json_extract(watch, '$.target.kind') = 'room' AND json_type(watch, '$.outcome') IS NULL
) THEN (SELECT waits FROM (${wakeDecision(threadId)})) ELSE 0 END`

const settledRoomWatch = `thread_id = ? AND id = ? AND input_id IS NULL
  AND json_extract(watch, '$.target.kind') = 'room' AND json_type(watch, '$.outcome') IS NOT NULL`

const roomPostWake = `json_extract(watch, '$.outcome.result') = 'met'`

const roomWatchAccess = `EXISTS (
  SELECT 1 FROM room_members m JOIN rooms r ON r.id = m.room
  WHERE m.thread_id = background_waits.thread_id
    AND m.room = json_extract(background_waits.watch, '$.target.room')
    AND NOT EXISTS (SELECT 1 FROM workspace_settings WHERE name = 'coordination' AND value = 'false')
    AND NOT EXISTS (SELECT 1 FROM projects WHERE path = r.project AND removed_at IS NOT NULL)
)`

export const roomWatchClaimSql = `SELECT 1 FROM background_waits WHERE ${settledRoomWatch}
  AND (NOT (${roomPostWake}) OR ${roomWatchAccess})`

export const roomWatchRefundSql = `UPDATE background_waits SET watch = json_remove(watch, '$.outcome')
  WHERE ${settledRoomWatch} AND ${roomPostWake} AND NOT ${roomWatchAccess} RETURNING id`

export const roomWakeRefundSql = 'DELETE FROM room_wakes WHERE thread_id = ? AND id = ?'

export const changedWaitsSql = `SELECT 1 WHERE ? <> (
  SELECT json_group_array(id) FROM (SELECT id FROM ${table} WHERE thread_id = ? ORDER BY id)
)`

export const holdsThread = (sql: SqlClient.SqlClient, id: Statement.Fragment) =>
  sql`EXISTS (SELECT 1 FROM background_waits WHERE thread_id = ${id} AND ready = 1)`

export const WaitNames = Schema.fromJsonString(Schema.NonEmptyArray(Schema.NonEmptyString))

const decodeNames = Schema.decodeUnknownEffect(Schema.Struct({ waits: Schema.NullOr(WaitNames) }))

export const readHeldWaits = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql.unsafe(`SELECT ${heldWaitsSql('?1', peerNamesSql)} AS waits`, [id]).pipe(
    Effect.flatMap(([row]) => decodeNames(row)),
    Effect.map(({ waits }) => waits),
  )

const SavedWait = Schema.Struct({
  id: Schema.Int,
  name: Schema.NonEmptyString,
  ready: Schema.BooleanFromBit,
  inputId: Schema.NullOr(InputId),
  runId: RunId,
  watch: Schema.NullOr(Schema.fromJsonString(ThreadWatch)),
})

export type SavedWait = typeof SavedWait.Type

export const savedWaits = (sql: SqlClient.SqlClient) => ({
  threads: SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: ThreadId }),
    execute: () => sql`SELECT DISTINCT thread_id AS id FROM background_waits`,
  })(undefined),
  read: SqlSchema.findAll({
    Request: ThreadId,
    Result: SavedWait,
    execute: (id) => sql`
      SELECT id, name, ready, input_id AS inputId, run_id AS runId, watch FROM background_waits
      WHERE thread_id = ${id} ORDER BY id
    `,
  }),
  acknowledge: (thread: ThreadId, id: number) =>
    Effect.asVoid(
      sql`DELETE FROM background_waits WHERE thread_id = ${thread} AND id = ${id} AND input_id IS NULL`,
    ),
  claim: (thread: ThreadId, ids: ReadonlyArray<number>) =>
    sql<{ readonly id: number }>`
      DELETE FROM background_waits
      WHERE thread_id = ${thread} AND id IN ${sql.in(ids)} AND input_id IS NULL
      RETURNING id
    `.pipe(Effect.map((rows) => rows.map(({ id }) => id))),
  release: (thread: ThreadId, ids: ReadonlyArray<number>) =>
    ids.length === 0
      ? Effect.void
      : Effect.asVoid(
          sql`DELETE FROM background_waits WHERE thread_id = ${thread} AND id IN ${sql.in(ids)}`,
        ),
})

export const activeWatchLimit = 8

const PendingWatch = Schema.Struct({
  threadId: ThreadId,
  id: Schema.Int,
  name: Schema.NonEmptyString,
  cwd: Schema.NonEmptyString,
  watch: Schema.fromJsonString(ThreadWatch),
})

export type PendingWatch = typeof PendingWatch.Type

type NewWatch = Pick<PendingWatch, 'threadId' | 'id' | 'name' | 'watch'> & {
  readonly runId: RunId
}

export const savedWatches = (sql: SqlClient.SqlClient) => {
  const pending = sql`watch IS NOT NULL AND json_type(watch, '$.outcome') IS NULL`

  const select = sql`
    SELECT w.thread_id AS threadId, w.id, w.name, t.cwd, w.watch
    FROM background_waits w JOIN threads t ON t.id = w.thread_id
    WHERE t.archived_at IS NULL AND ${pending}
  `

  return {
    pending: SqlSchema.findAll({
      Request: Schema.Void,
      Result: PendingWatch,
      execute: () => select,
    })(undefined),
    rooms: (room?: RoomId) =>
      SqlSchema.findAll({
        Request: Schema.Void,
        Result: PendingWatch,
        execute: () => sql`
          ${select} AND w.input_id IS NULL AND json_extract(w.watch, '$.target.kind') = 'room'
          ${room ? sql`AND json_extract(w.watch, '$.target.room') = ${room}` : sql``}
        `,
      })(undefined),
    find: (thread: ThreadId, id: number) =>
      SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: PendingWatch,
        execute: () => sql`${select} AND w.thread_id = ${thread} AND w.id = ${id}`,
      })(undefined),
    save: ({ threadId, id, runId, name, watch }: NewWatch) =>
      sql`
        INSERT INTO background_waits (thread_id, id, run_id, name, watch)
        SELECT id, ${id}, ${runId}, ${name}, ${JSON.stringify(watch)} FROM threads
        WHERE id = ${threadId} AND coordinator IS NULL AND archived_at IS NULL
          AND (
            SELECT COUNT(*) FROM background_waits WHERE thread_id = ${threadId} AND ${pending}
          ) < ${activeWatchLimit}
        RETURNING id
      `.pipe(Effect.map((rows) => rows.length > 0)),
    settle: (thread: ThreadId, id: number, outcome: WatchOutcome) =>
      sql`
        UPDATE background_waits SET watch = json_set(watch, '$.outcome', json(${JSON.stringify(outcome)}))
        WHERE thread_id = ${thread} AND id = ${id} AND ${pending}
        RETURNING id
      `.pipe(Effect.map((rows) => rows.length > 0)),
    cancel: (thread: ThreadId, id: number, startedAt?: number) =>
      sql<{ readonly room: RoomId | null }>`
        DELETE FROM background_waits WHERE thread_id = ${thread} AND id = ${id}
          AND (${pending} OR (input_id IS NULL AND json_extract(watch, '$.target.kind') = 'room'))
          AND ${startedAt === undefined ? sql`1` : sql`json_extract(watch, '$.startedAt') = ${startedAt}`}
        RETURNING json_extract(watch, '$.target.room') AS room
      `.pipe(Effect.map(([row]) => row)),
  }
}

export const releaseThreadWaits = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<ThreadId>,
) {
  const tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('background_waits', 'request_waits')
  `

  if (ids.length > 0) {
    for (const { name } of tables) {
      yield* sql`DELETE FROM ${sql(name)} WHERE thread_id IN ${sql.in(ids)}`
    }
  }
})
