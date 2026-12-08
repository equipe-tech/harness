import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { ThreadCatalogError } from './thread-catalog-error.ts'
import { storedThreadSettings } from './thread-settings.ts'

const ReclaimedWorktree = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
  head: Schema.NonEmptyString,
})

export type ReclaimedWorktree = typeof ReclaimedWorktree.Type

const ProjectWorktree = Schema.Struct({
  project: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
})

const onFindError = (cause: unknown) => new ThreadCatalogError({ operation: 'find', cause })

const onUpdateError = (cause: unknown) => new ThreadCatalogError({ operation: 'update', cause })

export const migrateThreadArchives = (sql: SqlClient.SqlClient, archivedColumn: boolean) =>
  Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS reclaimed_worktrees (
        path TEXT PRIMARY KEY NOT NULL,
        project TEXT NOT NULL,
        branch TEXT,
        head TEXT NOT NULL
      ) WITHOUT ROWID
    `

    yield* sql`
      CREATE TABLE IF NOT EXISTS discarded_worktrees (
        path TEXT PRIMARY KEY NOT NULL,
        project TEXT NOT NULL,
        losses TEXT NOT NULL
      ) WITHOUT ROWID
    `

    if (!archivedColumn) {
      yield* sql`ALTER TABLE threads ADD COLUMN archived_at INTEGER`
    }
  })

export const storedThreadArchives = (sql: SqlClient.SqlClient) => {
  const { ensureEditable } = storedThreadSettings(sql)

  const members = (id: ThreadId) =>
    sql<{ readonly id: ThreadId }>`
      SELECT id FROM threads WHERE id = ${id} OR coordinator = ${id} ORDER BY id
    `.pipe(Effect.map((rows) => rows.map((row) => row.id)))

  const idleWorktrees = SqlSchema.findAll({
    Request: Schema.Void,
    Result: ProjectWorktree,
    execute: () => sql`
      SELECT project, cwd AS path FROM threads
      WHERE project IS NOT NULL AND cwd <> project
      GROUP BY project, cwd HAVING SUM(archived_at IS NULL) = 0
      ORDER BY project, cwd
    `,
  })

  const reclaimed = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ReclaimedWorktree,
    execute: (path) =>
      sql`SELECT path, project, branch, head FROM reclaimed_worktrees WHERE path = ${path}`,
  })

  return {
    withWorkers: (id: ThreadId) => members(id).pipe(Effect.mapError(onFindError)),
    archive: (id: ThreadId, at: number) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* Effect.forEach(yield* members(id), ensureEditable, { discard: true })

            yield* sql`
              UPDATE threads SET archived_at = ${at}
              WHERE (id = ${id} OR coordinator = ${id}) AND archived_at IS NULL
            `
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ThreadSettingsOpenRun' ? cause : onUpdateError(cause),
          ),
        ),
    unarchive: (id: ThreadId) =>
      sql`UPDATE threads SET archived_at = NULL WHERE id = ${id} OR coordinator = ${id}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    idleWorktrees: idleWorktrees(undefined).pipe(Effect.mapError(onFindError)),
    worktreeIdle: (path: string) =>
      sql`SELECT 1 FROM threads WHERE cwd = ${path} AND archived_at IS NULL LIMIT 1`.pipe(
        Effect.map((rows) => rows.length === 0),
        Effect.mapError(onFindError),
      ),
    recordReclaim: ({ path, project, branch, head }: ReclaimedWorktree) =>
      sql`
        INSERT INTO reclaimed_worktrees (path, project, branch, head)
        VALUES (${path}, ${project}, ${branch}, ${head})
        ON CONFLICT (path) DO UPDATE SET project = excluded.project, branch = excluded.branch,
          head = excluded.head
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    reclaimed: (path: string) => reclaimed(path).pipe(Effect.mapError(onFindError)),
    forgetReclaim: (path: string) =>
      sql`DELETE FROM reclaimed_worktrees WHERE path = ${path}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
  }
}

export type ThreadArchives = ReturnType<typeof storedThreadArchives>
