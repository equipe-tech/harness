import { sep } from 'node:path'

import { archiveHistory } from '@harness/agent-loop/thread-store'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import { storedThreadSettings, ThreadSettingsOpenRun } from './thread-settings.ts'

const ReclaimedWorktree = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
  head: Schema.NonEmptyString,
})

type ReclaimedWorktree = typeof ReclaimedWorktree.Type

const ProjectWorktree = Schema.Struct({
  project: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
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

  const worktreeUsers = SqlSchema.findAll({
    Request: Schema.Struct({ path: Schema.NonEmptyString, real: Schema.NonEmptyString }),
    Result: Schema.Struct({
      id: ThreadId,
      cwd: Schema.NonEmptyString,
      project: Schema.NullOr(Schema.NonEmptyString),
      archivedAt: Schema.NullOr(Schema.Natural),
    }),
    execute: ({ path, real }) => sql`
      SELECT id, cwd, project, archived_at AS archivedAt FROM threads
      WHERE cwd IN (${path}, ${real}) OR instr(cwd, ${path + sep}) = 1 OR instr(cwd, ${real + sep}) = 1
        OR project IN (${path}, ${real}) OR instr(project, ${path + sep}) = 1 OR instr(project, ${real + sep}) = 1
    `,
  })

  return {
    withWorkers: (id: ThreadId) => members(id).pipe(Effect.mapError(onFindError)),
    archive: (id: ThreadId, at: number) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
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
              UPDATE threads SET archived_at = ${at}
              WHERE (id = ${id} OR coordinator = ${id}) AND archived_at IS NULL
              RETURNING id
            `

            yield* history.withdrawBackgroundInputs(archived.map((member) => member.id))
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
    worktreeUsers: (path: string, real: string) =>
      worktreeUsers({ path, real }).pipe(Effect.mapError(onFindError)),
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
