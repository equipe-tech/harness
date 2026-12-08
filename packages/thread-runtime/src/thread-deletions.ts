import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { ThreadCatalogError } from './thread-catalog-error.ts'
import { storedThreadSettings } from './thread-settings.ts'

const onFindError = (cause: unknown) => new ThreadCatalogError({ operation: 'find', cause })

const onUpdateError = (cause: unknown) => new ThreadCatalogError({ operation: 'update', cause })

export const storedThreadDeletions = (sql: SqlClient.SqlClient) => {
  const { ensureEditable } = storedThreadSettings(sql)

  const members = (id: ThreadId) =>
    sql<{ readonly id: ThreadId }>`
      SELECT id FROM threads WHERE id = ${id} OR coordinator = ${id} ORDER BY id
    `.pipe(Effect.map((rows) => rows.map((row) => row.id)))

  const eventTable = sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
  )

  return {
    remove: (id: ThreadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const removed = yield* members(id)

            yield* Effect.forEach(removed, ensureEditable, { discard: true })

            if (removed.length > 0 && (yield* eventTable)) {
              yield* sql`DELETE FROM thread_events WHERE thread_id IN ${sql.in(removed)}`
            }

            yield* sql`DELETE FROM threads WHERE id = ${id} OR coordinator = ${id}`

            return removed
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ThreadSettingsOpenRun' ? cause : onUpdateError(cause),
          ),
        ),
    otherUsers: (path: string, excluded: ReadonlyArray<ThreadId>) =>
      (excluded.length === 0
        ? sql`SELECT 1 FROM threads WHERE cwd = ${path} LIMIT 1`
        : sql`
            SELECT 1 FROM threads WHERE cwd = ${path} AND id NOT IN ${sql.in(excluded)} LIMIT 1
          `
      ).pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
    withWorkers: (id: ThreadId) => members(id).pipe(Effect.mapError(onFindError)),
  }
}

export type ThreadDeletions = ReturnType<typeof storedThreadDeletions>
