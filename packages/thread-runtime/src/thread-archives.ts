import { sep } from 'node:path'

import { archiveHistory } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { authorizeOrganization } from './coordination.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import type { ThreadCatalogError } from './thread-catalog-error.ts'
import { ThreadDeletionChanged } from './thread-deletions.ts'
import { storedThreadSettings, ThreadSettingsOpenRun } from './thread-settings.ts'

export type ArchiveCondition = {
  readonly source?: ThreadId | undefined
  readonly completedRevision?: string | undefined
}

export const WorktreeRevision = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
  head: Schema.NonEmptyString,
})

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
        losses TEXT NOT NULL,
        revision TEXT
      ) WITHOUT ROWID
    `

    const revision =
      yield* sql`SELECT 1 FROM pragma_table_info('discarded_worktrees') WHERE name = 'revision'`

    if (revision.length === 0) {
      yield* sql`ALTER TABLE discarded_worktrees ADD COLUMN revision TEXT`
    }

    if (!archivedColumn) {
      yield* sql`ALTER TABLE threads ADD COLUMN archived_at INTEGER`
    }
  })

export const storedThreadArchives = (sql: SqlClient.SqlClient) => {
  const { ensureEditable, readRun } = storedThreadSettings(sql)
  const history = archiveHistory(sql)

  const members = (id: ThreadId) =>
    sql<{ readonly id: ThreadId }>`
      SELECT id FROM threads WHERE id = ${id} OR coordinator = ${id} ORDER BY id
    `.pipe(Effect.map((rows) => rows.map((row) => row.id)))

  const reclaimed = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: WorktreeRevision,
    execute: (path) =>
      sql`SELECT path, project, branch, head FROM reclaimed_worktrees WHERE path = ${path}`,
  })

  const clearRestored = SqlSchema.findOne({
    Request: WorktreeRevision,
    Result: Schema.Unknown,
    execute: ({ path, project, branch, head }) => sql`
      DELETE FROM reclaimed_worktrees
      WHERE path = ${path} AND project = ${project} AND branch IS ${branch} AND head = ${head}
      RETURNING path
    `,
  })

  const worktreeUsers = SqlSchema.findAll({
    Request: Schema.Struct({ path: Schema.NonEmptyString, real: Schema.NonEmptyString }),
    Result: Schema.Struct({
      id: ThreadId,
      cwd: Schema.NonEmptyString,
      project: Schema.NullOr(Schema.NonEmptyString),
      archivedCheckout: Schema.NullOr(Schema.NonEmptyString),
      archivedAt: Schema.NullOr(Schema.Natural),
    }),
    execute: ({ path, real }) => sql`
      SELECT id, cwd, project, archived_at AS archivedAt, archived_checkout AS archivedCheckout FROM threads
      WHERE cwd IN (${path}, ${real}) OR instr(cwd, ${path + sep}) = 1 OR instr(cwd, ${real + sep}) = 1
        OR project IN (${path}, ${real}) OR instr(project, ${path + sep}) = 1 OR instr(project, ${real + sep}) = 1
    `,
  })

  return {
    withWorkers: (id: ThreadId) => members(id).pipe(Effect.mapError(onFindError)),
    archive: (
      id: ThreadId,
      at: number,
      checkout: string | null = null,
      { source, completedRevision }: ArchiveCondition = {},
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (source !== undefined) {
              yield* authorizeOrganization(sql, source, id)
            }

            if (completedRevision !== undefined) {
              const completed = yield* sql`
                SELECT 1 FROM threads WHERE id = ${id}
                  AND json_extract(lifecycle, '$.state') = 'Completed'
                  AND json_extract(lifecycle, '$.revision') = ${completedRevision}
              `

              if (completed.length === 0) {
                return yield* new ThreadDeletionChanged()
              }
            }

            yield* ensureEditable(id)

            for (const worker of yield* members(id)) {
              if (worker === id) {
                continue
              }

              const { runId, failure } = yield* readRun(worker)

              if (runId === undefined) {
                continue
              }

              if (failure === undefined) {
                return yield* new ThreadSettingsOpenRun()
              }

              yield* history.endPausedWorker(worker, runId, failure)
            }

            const archived = yield* sql<{ readonly id: ThreadId }>`
              UPDATE threads SET archived_at = ${at}, archived_checkout = ${checkout}
              WHERE (id = ${id} OR coordinator = ${id}) AND archived_at IS NULL
              RETURNING id
            `

            yield* history.withdrawBackgroundInputs(archived.map((member) => member.id))
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ThreadSettingsOpenRun' || cause._tag === 'ThreadDeletionChanged'
              ? cause
              : onUpdateError(cause),
          ),
        ),
    unarchive: (id: ThreadId) =>
      sql`UPDATE threads SET archived_at = NULL, archived_checkout = NULL WHERE id = ${id} OR coordinator = ${id}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
    worktreeUsers: (path: string, real: string) =>
      worktreeUsers({ path, real }).pipe(Effect.mapError(onFindError)),
    recordReclaim: ({ path, project, branch, head }: typeof WorktreeRevision.Type) =>
      sql`
        INSERT INTO reclaimed_worktrees (path, project, branch, head)
        VALUES (${path}, ${project}, ${branch}, ${head})
        ON CONFLICT (path) DO UPDATE SET project = excluded.project, branch = excluded.branch,
          head = excluded.head
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    reclaimed: (path: string) => reclaimed(path).pipe(Effect.mapError(onFindError)),
    commitRestore: <E>(
      saved: typeof WorktreeRevision.Type,
      remember: Effect.Effect<void, ThreadCatalogError>,
      activate: Effect.Effect<void, E>,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* remember

            yield* activate.pipe(
              Effect.mapError((error) => ({ _tag: 'ActivationFailed', error }) as const),
            )

            yield* clearRestored(saved)
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ActivationFailed' ? cause : onUpdateError(cause),
          ),
        ),
    forgetReclaim: (path: string) =>
      sql`DELETE FROM reclaimed_worktrees WHERE path = ${path}`.pipe(
        Effect.asVoid,
        Effect.mapError(onUpdateError),
      ),
  }
}

export type ThreadArchives = ReturnType<typeof storedThreadArchives>
