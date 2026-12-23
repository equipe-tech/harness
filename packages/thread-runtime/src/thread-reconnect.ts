import { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { onUpdateError } from './thread-catalog-error.ts'

const Reconnect = Schema.Struct({
  id: ThreadId,
  path: Schema.NonEmptyString,
  project: Schema.NullOr(Schema.NonEmptyString),
  nextPath: Schema.NonEmptyString,
  nextProject: Schema.NullOr(Schema.NonEmptyString),
})

export const reconnectCheckout = (sql: SqlClient.SqlClient) => {
  const moveCoordinator = SqlSchema.findOne({
    Request: Reconnect,
    Result: Schema.Unknown,
    execute: ({ id, path, project, nextPath, nextProject }) => sql`
      UPDATE threads SET cwd = ${nextPath}, project = ${nextProject}
      WHERE id = ${id} AND coordinator IS NULL AND archived_at IS NULL
        AND cwd = ${path} AND project IS ${project}
        AND ${nextProject} IS NOT ${nextPath}
        AND NOT EXISTS (
          SELECT 1 FROM threads WHERE coordinator = ${id}
            AND (cwd <> ${path} OR project IS NOT ${project} OR archived_at IS NOT NULL)
        )
        AND NOT EXISTS (
          SELECT 1 FROM threads WHERE (cwd = ${nextPath} AND cwd <> ${path})
            OR (cwd = ${path} AND id <> ${id} AND coordinator IS NOT ${id})
        )
        AND NOT EXISTS (
          SELECT 1 FROM thread_starts WHERE id = ${id}
            OR id IN (SELECT id FROM threads WHERE coordinator = ${id})
            OR json_extract(request, '$.checkout.path') IN (${path}, ${nextPath})
            OR (json_extract(request, '$.checkout._tag') IN ('Current', 'Branch')
              AND json_extract(request, '$.project') IN (${path}, ${nextPath}))
        )
        AND NOT EXISTS (SELECT 1 FROM reclaimed_worktrees WHERE path IN (${path}, ${nextPath}))
        AND NOT EXISTS (SELECT 1 FROM discarded_worktrees WHERE path IN (${path}, ${nextPath}))
        AND NOT EXISTS (
          SELECT 1 FROM automatic_branches WHERE (path = ${nextPath} AND path <> ${path})
            OR (path = ${path} AND (owner <> ${id} OR project <> ${project ?? path}))
        )
        AND NOT EXISTS (
          SELECT 1 FROM worktree_revisions WHERE (path = ${nextPath} AND path <> ${path})
            OR (path = ${path} AND project <> ${project ?? path})
        )
      RETURNING id
    `,
  })

  return Effect.fnUntraced(
    function* (request: typeof Reconnect.Type) {
      const { id, path, project, nextPath, nextProject } = request

      yield* moveCoordinator(request)

      yield* sql`
        UPDATE threads SET cwd = ${nextPath}, project = ${nextProject} WHERE coordinator = ${id}
      `

      yield* sql`
        UPDATE automatic_branches SET path = ${nextPath}, project = ${nextProject ?? nextPath}
        WHERE path = ${path}
      `

      yield* sql`
        UPDATE worktree_revisions SET path = ${nextPath}, project = ${nextProject ?? nextPath}
        WHERE path = ${path}
      `

      yield* sql`
        INSERT INTO project_directories (path, identity)
        SELECT ${nextProject ?? nextPath}, identity FROM project_directories WHERE path = ${project ?? path}
        ON CONFLICT (path) DO NOTHING
      `

      yield* sql`
        INSERT INTO projects (path) VALUES (${nextProject ?? nextPath})
        ON CONFLICT (path) DO UPDATE SET removed_at = NULL
      `

      yield* sql`INSERT INTO projects (path) VALUES (${project ?? path}) ON CONFLICT DO NOTHING`
    },
    sql.withTransaction,
    Effect.mapError(onUpdateError),
  )
}
