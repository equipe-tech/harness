import type { ThreadId } from '@harness/contracts/ids'
import { WorktreeLoss } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { ThreadCatalogError } from './thread-catalog-error.ts'
import { storedThreadSettings } from './thread-settings.ts'

const onFindError = (cause: unknown) => new ThreadCatalogError({ operation: 'find', cause })

const onUpdateError = (cause: unknown) => new ThreadCatalogError({ operation: 'update', cause })

const PendingDiscard = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  losses: Schema.Array(WorktreeLoss),
})

export type PendingDiscard = typeof PendingDiscard.Type

const SavedDiscard = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  losses: Schema.fromJsonString(Schema.Array(WorktreeLoss)),
})

export const storedThreadDeletions = (sql: SqlClient.SqlClient) => {
  const { ensureEditable } = storedThreadSettings(sql)

  const pendingDiscards = SqlSchema.findAll({
    Request: Schema.Void,
    Result: SavedDiscard,
    execute: () => sql`SELECT path, project, losses FROM discarded_worktrees ORDER BY path`,
  })

  const members = (id: ThreadId) =>
    sql<{ readonly id: ThreadId }>`
      SELECT id FROM threads WHERE id = ${id} OR coordinator = ${id} ORDER BY id
    `.pipe(Effect.map((rows) => rows.map((row) => row.id)))

  const eventTable = sql`SELECT 1 FROM pragma_table_info('thread_events') LIMIT 1`.pipe(
    Effect.map((rows) => rows.length > 0),
  )

  return {
    remove: (id: ThreadId, discard: PendingDiscard | null) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const removed = yield* members(id)

            yield* Effect.forEach(removed, ensureEditable, { discard: true })

            if (removed.length > 0 && (yield* eventTable)) {
              yield* sql`DELETE FROM thread_events WHERE thread_id IN ${sql.in(removed)}`
            }

            yield* sql`DELETE FROM threads WHERE id = ${id} OR coordinator = ${id}`

            if (discard !== null) {
              yield* sql`
                INSERT INTO discarded_worktrees (path, project, losses)
                VALUES (${discard.path}, ${discard.project}, ${JSON.stringify(discard.losses)})
                ON CONFLICT (path) DO UPDATE SET project = excluded.project,
                  losses = excluded.losses
              `
            }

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
    pendingDiscards: pendingDiscards(undefined).pipe(Effect.mapError(onFindError)),
    forgetDiscard: (path: string) =>
      sql`DELETE FROM discarded_worktrees WHERE path = ${path}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
  }
}

export type ThreadDeletions = ReturnType<typeof storedThreadDeletions>
