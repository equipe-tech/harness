import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { advanceRevision } from './history-revisions.ts'
import { insertedField as field } from './request-waits.ts'
import { readActiveHistory } from './saved-thread-history.ts'
import type { SavedRow } from './saved-thread-history.ts'

const table = 'thread_rewinds'

const tableSql = `CREATE TABLE ${table} (
  thread_id TEXT NOT NULL,
  marker INTEGER NOT NULL,
  first INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  PRIMARY KEY (thread_id, marker)
) STRICT, WITHOUT ROWID`

const removed = (tag: string, value: string) => `
  SELECT json_extract(payload, '$.${value}') FROM thread_events
  WHERE thread_id = NEW.thread_id AND sequence >= ${field('first')} AND sequence < NEW.sequence
    AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$._tag') = '${tag}' END
`

const triggerSql = `CREATE TRIGGER ${table}_track AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN ${field('_tag')} = 'HistoryRewound' END
  BEGIN
    ${advanceRevision('NEW.thread_id')}
    INSERT INTO ${table} (thread_id, marker, first, revision)
      SELECT thread_id, NEW.sequence, ${field('first')}, revision
      FROM thread_history_revisions WHERE thread_id = NEW.thread_id;
    DELETE FROM background_waits WHERE thread_id = NEW.thread_id
      AND run_id IN (${removed('InputAccepted', 'runId')});
    DELETE FROM request_waits WHERE thread_id = NEW.thread_id
      AND request IN (${removed('ThreadRequested', 'request')});
  END`

const savedDefinitions = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly definition: string }>`
      SELECT sql AS definition FROM sqlite_schema WHERE name IN (${table}, ${`${table}_track`})
    `,
    (rows) => new Set(rows.map(({ definition }) => definition)),
  )

export const threadRewindsReady = (sql: SqlClient.SqlClient) =>
  Effect.map(savedDefinitions(sql), (saved) =>
    [tableSql, triggerSql].every((definition) => saved.has(definition)),
  )

export const installThreadRewinds = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const saved = yield* savedDefinitions(sql)

  if (!saved.has(tableSql)) {
    yield* sql.unsafe(tableSql)
  }

  if (!saved.has(triggerSql)) {
    yield* sql.unsafe(`DROP TRIGGER IF EXISTS ${table}_track`)

    yield* sql.unsafe(triggerSql)
  }
})

const tracksRewinds = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ${table}`,
    (tables) => tables.length > 0,
  )

export const activeSequence = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  grantedThrough = Number.MAX_SAFE_INTEGER,
) =>
  Effect.map(tracksRewinds(sql), (tracked) =>
    tracked
      ? sql`
          NOT EXISTS (
            SELECT 1 FROM thread_rewinds
            WHERE thread_id = ${threadId} AND sequence >= first AND sequence < marker
              AND marker <= ${grantedThrough}
          )
        `
      : sql`1`,
  )

export const activeEvents = (sql: SqlClient.SqlClient) =>
  Effect.map(tracksRewinds(sql), (tracked) =>
    tracked
      ? sql`
          NOT EXISTS (
            SELECT 1 FROM thread_rewinds w
            WHERE w.thread_id = thread_events.thread_id
              AND thread_events.sequence >= w.first AND thread_events.sequence < w.marker
          )
        `
      : sql`1`,
  )

export const rewoundAfter = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  through: number,
) {
  if (!(yield* tracksRewinds(sql))) {
    return false
  }

  const rows = yield* sql`
    SELECT 1 FROM thread_rewinds
    WHERE thread_id = ${threadId} AND first <= ${through} AND marker > ${through} LIMIT 1
  `

  return rows.length > 0
})

export const readRewoundHistory = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  through: number,
) {
  if (!(yield* rewoundAfter(sql, threadId, through))) {
    return undefined
  }

  const rows = yield* sql<SavedRow>`
    SELECT sequence, payload, output_zstd, recorded_at AS recordedAt FROM thread_events
    WHERE thread_id = ${threadId} AND sequence <= ${through} ORDER BY sequence
  `

  return (yield* readActiveHistory(rows, 0)).events
})
