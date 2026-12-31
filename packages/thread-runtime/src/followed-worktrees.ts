import { sep } from 'node:path'

import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onFindError, onUpdateError } from './thread-catalog-error.ts'
import { storedThreadSettings } from './thread-settings.ts'

const FollowedWorktree = Schema.Struct({
  id: ThreadId,
  project: Schema.NonEmptyString,
  path: Schema.NonEmptyString,
})

type FollowedWorktree = typeof FollowedWorktree.Type

export const migrateFollowedWorktrees = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`
    CREATE TABLE IF NOT EXISTS followed_worktrees (
      thread_id TEXT NOT NULL,
      path TEXT NOT NULL,
      PRIMARY KEY (thread_id, path)
    ) WITHOUT ROWID
  `

  yield* sql`
    CREATE TRIGGER IF NOT EXISTS forget_followed_worktrees AFTER DELETE ON threads
    BEGIN
      DELETE FROM followed_worktrees WHERE thread_id = OLD.id;
    END
  `
})

export const storedFollowedWorktrees = (sql: SqlClient.SqlClient) => {
  const { ensureEditable, readRun } = storedThreadSettings(sql)

  const isEditable = (id: ThreadId) =>
    ensureEditable(id).pipe(
      Effect.as(true),
      Effect.catchTag('ThreadSettingsOpenRun', () => Effect.succeed(false)),
    )

  const isIdle = Effect.fnUntraced(function* (id: ThreadId) {
    if (!(yield* isEditable(id))) {
      return false
    }

    const workers = yield* sql<{ readonly id: ThreadId }>`
      SELECT id FROM threads WHERE coordinator = ${id} ORDER BY id
    `

    for (const worker of workers) {
      const { runId, failure } = yield* readRun(worker.id)

      if (runId !== undefined && failure === undefined) {
        return false
      }
    }

    return true
  })

  const enter = SqlSchema.findAll({
    Request: FollowedWorktree,
    Result: Schema.Unknown,
    execute: ({ id, project, path }) => sql`
      UPDATE threads SET cwd = ${path}, project = ${project}
      WHERE id = ${id} AND coordinator IS NULL AND archived_at IS NULL
        AND cwd = ${project} AND (project IS NULL OR project = ${project})
        AND NOT EXISTS (
          SELECT 1 FROM threads WHERE cwd = ${path} OR project = ${path}
            OR instr(cwd, ${path + sep}) = 1 OR instr(project, ${path + sep}) = 1
        )
        AND NOT EXISTS (
          SELECT 1 FROM thread_starts WHERE json_extract(request, '$.project') = ${path}
            OR json_extract(request, '$.checkout.path') = ${path}
        )
        AND NOT EXISTS (SELECT 1 FROM reclaimed_worktrees WHERE path = ${path})
        AND NOT EXISTS (SELECT 1 FROM discarded_worktrees WHERE path = ${path})
        AND NOT EXISTS (SELECT 1 FROM automatic_branches WHERE path = ${path})
        AND NOT EXISTS (
          SELECT 1 FROM followed_worktrees WHERE thread_id = ${id} AND path = ${path}
        )
      RETURNING id
    `,
  })

  const exit = SqlSchema.findAll({
    Request: FollowedWorktree,
    Result: Schema.Unknown,
    execute: ({ id, project, path }) => sql`
      UPDATE threads SET cwd = ${project}, project = NULL
      WHERE id = ${id} AND coordinator IS NULL AND archived_at IS NULL
        AND cwd = ${path} AND project = ${project}
        AND EXISTS (SELECT 1 FROM followed_worktrees WHERE thread_id = ${id} AND path = ${path})
        AND NOT EXISTS (SELECT 1 FROM reclaimed_worktrees WHERE path = ${path})
      RETURNING id
    `,
  })

  const forgetRevision = (path: string) => sql`
    DELETE FROM worktree_revisions WHERE path = ${path}
      AND NOT EXISTS (SELECT 1 FROM threads WHERE cwd = ${path})
  `

  const follow = Effect.fnUntraced(function* (
    request: FollowedWorktree,
    verify: Effect.Effect<void, WorkspaceError>,
  ) {
    const { id, project, path } = request

    if (!(yield* isIdle(id))) {
      return false
    }

    yield* forgetRevision(path)

    if ((yield* enter(request)).length === 0) {
      return false
    }

    yield* sql`
      UPDATE threads SET cwd = ${path}, project = ${project}
      WHERE coordinator = ${id} AND cwd = ${project}
    `

    yield* sql`INSERT INTO followed_worktrees (thread_id, path) VALUES (${id}, ${path})`

    yield* verify

    return true
  })

  const leave = Effect.fnUntraced(function* (request: FollowedWorktree) {
    const { id, project, path } = request

    if (!(yield* isIdle(id)) || (yield* exit(request)).length === 0) {
      return false
    }

    yield* sql`
      UPDATE threads SET cwd = ${project}, project = NULL
      WHERE coordinator = ${id} AND cwd = ${path}
    `

    yield* forgetRevision(path)

    return true
  })

  return {
    includes: (id: ThreadId, path: string) =>
      sql`SELECT 1 FROM followed_worktrees WHERE thread_id = ${id} AND path = ${path}`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
    isFollowed: (path: string) =>
      sql`SELECT 1 FROM followed_worktrees WHERE path = ${path} LIMIT 1`.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(onFindError),
      ),
    follow: (...request: Parameters<typeof follow>) =>
      sql.withTransaction(follow(...request)).pipe(Effect.mapError(onUpdateError)),
    leave: (request: FollowedWorktree) =>
      sql.withTransaction(leave(request)).pipe(Effect.mapError(onUpdateError)),
  }
}
