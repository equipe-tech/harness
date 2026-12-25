import { InputId, ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient, Statement } from 'effect/sql'

const table = 'background_waits'

const tableSql = `CREATE TABLE ${table} (
  thread_id TEXT NOT NULL,
  id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  name TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  input_id TEXT,
  PRIMARY KEY (thread_id, id)
) STRICT, WITHOUT ROWID`

const field = (path: string) => `json_extract(NEW.payload, '$.${path}')`

const when = (tag: string) => `${field('_tag')} = '${tag}'`

const triggerSql = `CREATE TRIGGER ${table}_track AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN ${field('_tag')} IN (
    'CommandSessionOpened', 'CommandSessionClosed', 'InputQueued', 'InputAccepted',
    'InputWithdrawn', 'RunEnded', 'RunCancelled'
  ) END
  BEGIN
    INSERT OR IGNORE INTO ${table} (thread_id, id, run_id, name)
      SELECT NEW.thread_id, ${field('sessionId')}, ${field('runId')}, ${field('background.name')}
      WHERE ${when('CommandSessionOpened')} AND ${field('background.completion')} = 'resume';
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

const definitions = [tableSql, triggerSql]

export const backgroundWaitsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly definition: string }>`
      SELECT sql AS definition FROM sqlite_schema WHERE tbl_name IN (${table}, 'thread_events')
        AND name IN (${table}, ${`${table}_track`})
    `,
    (rows) => {
      const saved = new Set(rows.map(({ definition }) => definition))

      return definitions.every((definition) => saved.has(definition))
    },
  )

export const installBackgroundWaits = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  if (yield* backgroundWaitsReady(sql)) {
    return
  }

  yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${table}_track`)

  yield* sql.unsafe(`DROP TABLE IF EXISTS ${table}`)

  for (const definition of definitions) {
    yield* sql.unsafe(definition)
  }
})

const hasBackgroundWaits = `SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '${table}'`

export const heldWaitsSql = (threadId: string) =>
  `(SELECT json_group_array(name) FROM (
    SELECT name FROM ${table} WHERE thread_id = ${threadId} AND ready = 1 ORDER BY name, id
  ) HAVING COUNT(*) > 0)`

export const holdsThread = (sql: SqlClient.SqlClient, id: Statement.Fragment) =>
  sql`EXISTS (SELECT 1 FROM background_waits WHERE thread_id = ${id} AND ready = 1)`

export const WaitNames = Schema.fromJsonString(Schema.NonEmptyArray(Schema.NonEmptyString))

const decodeNames = Schema.decodeUnknownEffect(Schema.Struct({ waits: Schema.NullOr(WaitNames) }))

export const readHeldWaits = (sql: SqlClient.SqlClient, id: ThreadId) =>
  sql.unsafe(`SELECT ${heldWaitsSql('?')} AS waits`, [id]).pipe(
    Effect.flatMap(([row]) => decodeNames(row)),
    Effect.map(({ waits }) => waits),
  )

const SavedWait = Schema.Struct({
  id: Schema.Int,
  name: Schema.NonEmptyString,
  ready: Schema.BooleanFromBit,
  inputId: Schema.NullOr(InputId),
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
      SELECT id, name, ready, input_id AS inputId FROM background_waits
      WHERE thread_id = ${id} ORDER BY id
    `,
  }),
  abandon: (thread: ThreadId, inputId: InputId) =>
    Effect.asVoid(
      sql`DELETE FROM background_waits WHERE thread_id = ${thread} AND input_id = ${inputId}`,
    ),
  release: (thread: ThreadId, ids: ReadonlyArray<number>) =>
    ids.length === 0
      ? Effect.void
      : Effect.asVoid(
          sql`DELETE FROM background_waits WHERE thread_id = ${thread} AND id IN ${sql.in(ids)}`,
        ),
})

export const releaseThreadWaits = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  ids: ReadonlyArray<ThreadId>,
) {
  if (ids.length > 0 && (yield* sql.unsafe(hasBackgroundWaits)).length > 0) {
    yield* sql`DELETE FROM background_waits WHERE thread_id IN ${sql.in(ids)}`
  }
})
