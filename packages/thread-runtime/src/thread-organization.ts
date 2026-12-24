import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient, Statement } from 'effect/sql'

import { authorizeOrganization } from './coordination.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'

export const migrateThreadOrganization = (
  sql: SqlClient.SqlClient,
  named: (column: string) => boolean,
) =>
  Effect.gen(function* () {
    if (!named('title')) {
      yield* sql`ALTER TABLE threads ADD COLUMN title TEXT`
    }

    if (!named('pinned_at')) {
      yield* sql`ALTER TABLE threads ADD COLUMN pinned_at INTEGER`
    }
  })

const updated = (rows: ReadonlyArray<unknown>) => rows.length > 0

export const firstAcceptedInput = (sql: SqlClient.SqlClient, threadId: Statement.Fragment) => {
  const queued = sql`CASE WHEN json_valid(q.payload) THEN q.payload END`
  const accepted = sql`CASE WHEN json_valid(a.payload) THEN a.payload END`

  return sql`
    SELECT a.sequence, (
      SELECT json_extract(${queued}, '$.text') FROM thread_events q
      WHERE q.thread_id = a.thread_id AND q.sequence < a.sequence
        AND json_extract(${queued}, '$._tag') = 'InputQueued' AND json_type(${queued}, '$.text') = 'text'
        AND json_extract(${queued}, '$.inputId') = json_extract(${accepted}, '$.inputId')
      LIMIT 1
    ) AS text FROM thread_events a
    WHERE a.thread_id = ${threadId} AND json_extract(${accepted}, '$._tag') = 'InputAccepted'
    ORDER BY a.sequence LIMIT 1
  `
}

const authorized = <A, E>(
  sql: SqlClient.SqlClient,
  id: ThreadId,
  source: ThreadId | undefined,
  write: Effect.Effect<A, E>,
) =>
  source === undefined
    ? write
    : sql.withTransaction(Effect.andThen(authorizeOrganization(sql, source, id), write))

export const storedThreadOrganization = (sql: SqlClient.SqlClient) => ({
  firstTitleInput: (id: ThreadId, sequence: number) =>
    sql<{
      readonly project: string
      readonly cwd: string
      readonly text: string
    }>`
      SELECT COALESCE(t.project, t.cwd) AS project, t.cwd, input.text
      FROM threads t, (${firstAcceptedInput(sql, sql`${id}`)}) input
      WHERE t.id = ${id} AND t.coordinator IS NULL AND t.title IS NULL
        AND input.sequence = ${sequence} AND input.text IS NOT NULL
    `.pipe(
      Effect.map(([row]) => row),
      Effect.mapError(onFindError),
    ),
  setAutomaticTitle: (id: ThreadId, title: string) =>
    sql`
      UPDATE threads SET title = ${title}
      WHERE id = ${id} AND title IS NULL AND coordinator IS NULL RETURNING id
    `.pipe(Effect.map(updated), Effect.mapError(onUpdateError)),
  rename: (id: ThreadId, title: string, source?: ThreadId) =>
    authorized(
      sql,
      id,
      source,
      sql`UPDATE threads SET title = ${title} WHERE id = ${id} AND coordinator IS NULL RETURNING id`,
    ).pipe(Effect.map(updated), Effect.mapError(onUpdateError)),
  pin: (id: ThreadId, at: number | null, source?: ThreadId) =>
    authorized(
      sql,
      id,
      source,
      sql`UPDATE threads SET pinned_at = ${at} WHERE id = ${id} AND coordinator IS NULL RETURNING id`,
    ).pipe(Effect.map(updated), Effect.mapError(onUpdateError)),
  markUnread: (id: ThreadId) =>
    sql`
      UPDATE threads SET read_sequence = 0 WHERE id = ${id} AND coordinator IS NULL RETURNING id
    `.pipe(Effect.map(updated), Effect.mapError(onUpdateError)),
})

export type ThreadOrganization = ReturnType<typeof storedThreadOrganization>
