import { sep } from 'node:path'

import { releaseThreadWaits } from '@harness/agent-loop/background-waits'
import { archiveHistory } from '@harness/agent-loop/thread-store'
import type { ConfirmedTeam } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Data, Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { admitReaders, checkRestore, reserveBoardChange } from './board-admission.ts'
import { authorizeOrganization } from './coordination.ts'
import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import type { ThreadCatalogError } from './thread-catalog-error.ts'
import { ThreadDeletionChanged } from './thread-deletions.ts'
import { storedThreadSettings, ThreadSettingsOpenRun } from './thread-settings.ts'

export type ArchiveCondition = {
  readonly source?: ThreadId | undefined
  readonly completedRevision?: string | undefined
}

class ThreadMembersChanged extends Data.TaggedError('ThreadMembersChanged') {}

type ArchiveGuard = ArchiveCondition & { readonly members?: ReadonlyArray<ThreadId> }

const sameMembers = Schema.toEquivalence(Schema.Array(ThreadId))

export const WorktreeRevision = Schema.Struct({
  path: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  branch: Schema.NullOr(Schema.NonEmptyString),
  head: Schema.NonEmptyString,
})

export const migrateThreadArchives = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      CREATE TABLE IF NOT EXISTS reclaimed_worktrees (
        path TEXT PRIMARY KEY NOT NULL,
        project TEXT NOT NULL,
        branch TEXT,
        head TEXT NOT NULL,
        restore_token TEXT
      ) WITHOUT ROWID
    `

    const [receipt] = yield* sql`
      SELECT 1 FROM pragma_table_info('reclaimed_worktrees') WHERE name = 'restore_token'
    `

    if (!receipt) {
      yield* sql`ALTER TABLE reclaimed_worktrees ADD COLUMN restore_token TEXT`
    }

    yield* sql`
      CREATE TABLE IF NOT EXISTS discarded_worktrees (
        path TEXT PRIMARY KEY NOT NULL,
        project TEXT NOT NULL,
        losses TEXT NOT NULL,
        revision TEXT
      ) WITHOUT ROWID
    `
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
    Result: Schema.Struct({
      ...WorktreeRevision.fields,
      restoreToken: Schema.NullOr(Schema.NonEmptyString),
    }),
    execute: (path) =>
      sql`SELECT path, project, branch, head, restore_token AS restoreToken
        FROM reclaimed_worktrees WHERE path = ${path}`,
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

  const ensureCondition = Effect.fnUntraced(function* (
    id: ThreadId,
    { source, completedRevision }: ArchiveCondition,
  ) {
    if (source !== undefined) {
      yield* authorizeOrganization(sql, source, id)
    }

    if (completedRevision === undefined) {
      return
    }

    const completed = yield* sql`
      SELECT 1 FROM threads WHERE id = ${id}
        AND json_extract(lifecycle, '$.state') = 'Completed'
        AND json_extract(lifecycle, '$.revision') = ${completedRevision}
    `

    if (completed.length === 0) {
      return yield* new ThreadDeletionChanged()
    }
  })

  return {
    ensureCondition: (id: ThreadId, condition: ArchiveCondition) =>
      ensureCondition(id, condition).pipe(
        Effect.mapError((cause) =>
          cause._tag === 'ThreadDeletionChanged' ? cause : onFindError(cause),
        ),
      ),
    withWorkers: (id: ThreadId) => members(id).pipe(Effect.mapError(onFindError)),
    archive: (
      id: ThreadId,
      at: number,
      checkout: string | null = null,
      { members: expected, ...condition }: ArchiveGuard = {},
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* ensureCondition(id, condition)

            yield* ensureEditable(id)

            const current = yield* members(id)

            if (expected !== undefined && !sameMembers(current, expected)) {
              return yield* new ThreadMembersChanged()
            }

            for (const worker of current) {
              if (worker === id) {
                continue
              }

              const { runId, failure } = yield* readRun(worker)

              if (runId === undefined) {
                continue
              }

              if (failure === undefined) {
                return yield* new ThreadSettingsOpenRun({ threadId: worker })
              }

              yield* history.endPausedWorker(worker, runId, failure)
            }

            const archived = yield* sql<{ readonly id: ThreadId }>`
              UPDATE threads SET archived_at = ${at}, archived_checkout = ${checkout}
              WHERE (id = ${id} OR coordinator = ${id}) AND archived_at IS NULL
              RETURNING id
            `

            const ids = archived.map((member) => member.id)

            yield* history.withdrawBackgroundInputs(ids)

            yield* releaseThreadWaits(sql, ids)
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === 'ThreadSettingsOpenRun' ||
            cause._tag === 'ThreadMembersChanged' ||
            cause._tag === 'ThreadDeletionChanged'
              ? cause
              : onUpdateError(cause),
          ),
        ),
    checkUnarchive: (id: ThreadId, confirmed?: ConfirmedTeam) => checkRestore(sql, id, confirmed),
    reserveRestore: (id: ThreadId, confirmed?: ConfirmedTeam) =>
      reserveBoardChange(sql, id, 'Restore', confirmed),
    unarchive: (id: ThreadId, confirmed?: ConfirmedTeam) =>
      Effect.gen(function* () {
        const archived = yield* sql`
          SELECT 1 FROM threads WHERE id = ${id} AND archived_at IS NOT NULL
        `

        yield* admitReaders(
          sql,
          { thread: id },
          archived.length > 0 ? [id] : [],
          confirmed,
          sql`UPDATE threads SET archived_at = NULL, archived_checkout = NULL WHERE id = ${id} OR coordinator = ${id}`,
        ).pipe(
          Effect.catchTag('RoomError', () =>
            Effect.fail(new WorkspaceError({ reason: 'DeletionChanged' })),
          ),
        )
      }).pipe(Effect.mapError(onUpdateError)),
    worktreeUsers: (path: string, real: string) =>
      worktreeUsers({ path, real }).pipe(Effect.mapError(onFindError)),
    recordReclaim: ({ path, project, branch, head }: typeof WorktreeRevision.Type) =>
      sql`
        INSERT INTO reclaimed_worktrees (path, project, branch, head)
        VALUES (${path}, ${project}, ${branch}, ${head})
        ON CONFLICT (path) DO UPDATE SET project = excluded.project, branch = excluded.branch,
          head = excluded.head, restore_token = NULL
      `.pipe(Effect.asVoid, Effect.mapError(onUpdateError)),
    reclaimed: (path: string) => reclaimed(path).pipe(Effect.mapError(onFindError)),
    reclaimedRevision: ({
      project,
      branch,
      head,
    }: Pick<typeof WorktreeRevision.Type, 'project' | 'branch' | 'head'>) =>
      sql`
        SELECT 1 FROM reclaimed_worktrees
        WHERE project = ${project} AND branch IS ${branch} AND head = ${head} LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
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
