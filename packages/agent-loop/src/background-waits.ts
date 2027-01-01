import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/room'
import { ThreadWatch } from '@harness/contracts/thread-watch'
import type { WatchOutcome } from '@harness/contracts/thread-watch'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient, Statement } from 'effect/sql'

import { wakeDecision } from './outcome-wakes.ts'
import { inputKey, settlement } from './participant-event-indexes.ts'
import { recoverContinuations } from './participant-wait-recovery.ts'
import {
  derivedNamesSql,
  hasRequestWait,
  insertedField as field,
  peerNamesSql,
} from './request-waits.ts'
import { savedAccepted, savedLifecycle, savedReceipt } from './thread-event-filters.ts'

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

const followUpSql = `CREATE INDEX ${continuations}_follow_up ON ${continuations} (thread_id, admitted, queued, id)
  WHERE queued IS NOT NULL`

const firstSettlement = `NOT EXISTS (
    SELECT 1 FROM thread_events INDEXED BY thread_events_input_settlement
    WHERE thread_id = NEW.thread_id AND ${settlement('payload')}
      AND ${inputKey('payload')} IN (input, '') AND sequence > submitted AND sequence < acceptance
  )`

const finishedExclusively = `(
    SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = 'RunEnded'
      AND json_type(payload, '$.failure') IS NULL END
    FROM thread_events INDEXED BY thread_events_lifecycle
    WHERE thread_id = NEW.thread_id AND sequence > acceptance AND ${savedLifecycle}
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.runId') = NEW.run_id
        AND json_extract(payload, '$._tag') IN ('InputAccepted', 'QuestionAnswered', 'RunEnded', 'RunCancelled', 'RunPaused')
      ELSE 1 END
    ORDER BY sequence LIMIT 1
  )`

const owned = `SELECT CASE WHEN COUNT(*) = 1 AND json_type(receipt, '$.origin') IS NULL AND (
    (json_type(receipt, '$.conversation') = 'text' AND json_type(receipt, '$.continuation') IS NULL
      AND json_type(receipt, '$.background') IS NULL)
    OR (json_array_length(receipt, '$.background') > 0 AND NOT EXISTS (
      SELECT 1 FROM json_each(receipt, '$.background') report WHERE NOT EXISTS (
        SELECT 1 FROM ${continuations} INDEXED BY ${continuations}_follow_up
        WHERE thread_id = NEW.thread_id AND admitted = acceptance AND queued = submitted
          AND id = json_extract(report.value, '$.id')
      )
    ))
  ) THEN ${firstSettlement} AND ${finishedExclusively} END
  FROM (
    SELECT sequence AS acceptance, json_extract(payload, '$.inputId') AS input
    FROM thread_events INDEXED BY thread_events_accepted_run
    WHERE thread_id = NEW.thread_id AND ${savedAccepted} AND json_extract(payload, '$.runId') = NEW.run_id
  ) LEFT JOIN (
    SELECT sequence AS submitted, payload AS receipt
    FROM thread_events INDEXED BY thread_events_input_receipt
    WHERE thread_id = NEW.thread_id AND ${savedReceipt} AND json_extract(payload, '$._tag') = 'InputQueued'
  ) ON submitted < acceptance AND json_extract(receipt, '$.inputId') = input`

const scopeSql = `CREATE TRIGGER ${continuations}_scope BEFORE INSERT ON ${continuations}
  WHEN NOT EXISTS (
    SELECT 1 FROM ${continuations}
    WHERE thread_id = NEW.thread_id AND id = NEW.id AND run_id = NEW.run_id
  ) AND (${owned}) IS NOT 1
  BEGIN
    SELECT RAISE(IGNORE);
  END`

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
  { kind: 'INDEX', name: `${continuations}_follow_up`, definition: followUpSql },
  { kind: 'TRIGGER', name: `${continuations}_scope`, definition: scopeSql },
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

export const installBackgroundWaits = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const saved = yield* savedDefinitions(sql)

  if (!saved.has(tableSql)) {
    saved.delete(releaseSql)
  }

  if (!saved.has(continuationsSql)) {
    saved.delete(pendingSql)

    saved.delete(followUpSql)

    saved.delete(scopeSql)
  }

  for (const { kind, name, definition } of definitions) {
    if (!saved.has(definition)) {
      yield* sql.unsafe(`DROP ${kind} IF EXISTS ${name}`)

      yield* sql.unsafe(definition)
    }
  }

  if (![continuationsSql, triggerSql, releaseSql].every((definition) => saved.has(definition))) {
    yield* recoverContinuations(sql, 'History')
  } else if (!saved.has(scopeSql)) {
    yield* recoverContinuations(sql, 'Registered')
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
