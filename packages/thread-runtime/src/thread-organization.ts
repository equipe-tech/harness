import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { onUpdateError } from './thread-catalog-error.ts'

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

export const storedThreadOrganization = (sql: SqlClient.SqlClient) => ({
  rename: (id: ThreadId, title: string) =>
    sql`
      UPDATE threads SET title = ${title} WHERE id = ${id} AND coordinator IS NULL RETURNING id
    `.pipe(Effect.map(updated), Effect.mapError(onUpdateError)),
  pin: (id: ThreadId, at: number | null) =>
    sql`
      UPDATE threads SET pinned_at = ${at} WHERE id = ${id} AND coordinator IS NULL RETURNING id
    `.pipe(Effect.map(updated), Effect.mapError(onUpdateError)),
  markUnread: (id: ThreadId) =>
    sql`
      UPDATE threads SET read_sequence = 0 WHERE id = ${id} AND coordinator IS NULL RETURNING id
    `.pipe(Effect.map(updated), Effect.mapError(onUpdateError)),
})

export type ThreadOrganization = ReturnType<typeof storedThreadOrganization>
