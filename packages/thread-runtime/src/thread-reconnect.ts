import { ThreadId } from '@harness/contracts/ids'
import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { SqlSchema } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { lastRoomOf } from './room-logs.ts'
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
      WHERE id = ${id} AND coordinator IS NULL
        AND cwd = ${path} AND project IS ${project}
        AND ${nextProject} IS NOT ${nextPath}
        AND NOT EXISTS (
          SELECT 1 FROM threads worker WHERE worker.coordinator = ${id}
            AND (worker.cwd <> ${path} OR worker.project IS NOT ${project}
              OR (worker.archived_at IS NULL) <> (threads.archived_at IS NULL))
        )
        AND NOT EXISTS (
          SELECT 1 FROM threads WHERE (cwd = ${nextPath} AND cwd <> ${path})
            OR project = ${nextPath}
            OR (cwd = ${path} AND id <> ${id} AND coordinator IS NOT ${id})
        )
        AND NOT EXISTS (
          SELECT 1 FROM project_directories WHERE path = ${nextProject ?? nextPath}
            AND identity IS NOT (SELECT identity FROM project_directories WHERE path = ${project ?? path})
        )
        AND NOT EXISTS (
          SELECT 1 FROM thread_starts JOIN remote_thread_starts USING (id) WHERE id = ${id}
        )
        AND NOT EXISTS (
          SELECT 1 FROM thread_starts WHERE id = ${id} AND (
            failure IS NULL OR origin_input IS NOT threads.origin_input
            OR json_extract(request, '$.project') IS NOT ${project ?? path}
            OR CASE json_extract(request, '$.checkout._tag')
              WHEN 'Worktree' THEN json_extract(request, '$.checkout.path') IS NOT ${path}
              WHEN 'NewWorktree' THEN ${project} IS NULL
              ELSE ${project} IS NOT NULL END
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM thread_starts WHERE id <> ${id} AND (
            id IN (SELECT id FROM threads WHERE coordinator = ${id})
            OR json_extract(request, '$.checkout.path') IN (${path}, ${nextPath})
            OR (json_extract(request, '$.checkout._tag') IN ('Current', 'Branch')
              AND json_extract(request, '$.project') IN (${path}, ${nextPath}))
          )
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
    function* (
      request: typeof Reconnect.Type,
      register: Effect.Effect<void, WorkspaceError> = Effect.void,
    ) {
      const { id, path, project, nextPath, nextProject } = request
      const source = project ?? path
      const destination = nextProject ?? nextPath

      if (source !== destination) {
        const room = yield* lastRoomOf(sql, id)

        if (room) {
          yield* sql`UPDATE rooms SET project = ${destination} WHERE id = ${room.id} AND project = ${source}`
        }
      }

      yield* moveCoordinator(request)

      yield* register

      if (path !== nextPath) {
        yield* sql`DELETE FROM worktree_placements WHERE path = ${path}`
      } else if (project && nextProject && project !== nextProject) {
        yield* sql`
          INSERT INTO worktree_placements (path, project, original_project)
          VALUES (${path}, ${nextProject}, ${project})
          ON CONFLICT (path) DO UPDATE SET project = excluded.project
        `
      }

      yield* sql`
        UPDATE thread_starts SET revision = revision + 1,
          request = CASE json_extract(request, '$.checkout._tag')
            WHEN 'Worktree' THEN json_set(request, '$.project', ${destination}, '$.checkout.path', ${nextPath})
            ELSE json_set(request, '$.project', ${destination}) END
        WHERE id = ${id} AND failure IS NOT NULL
      `

      yield* sql`
        UPDATE threads SET cwd = ${nextPath}, project = ${nextProject} WHERE coordinator = ${id}
      `

      yield* sql`
        UPDATE automatic_branches SET path = ${nextPath}, project = ${destination}
        WHERE path = ${path}
      `

      yield* sql`
        UPDATE worktree_revisions SET path = ${nextPath}, project = ${destination}
        WHERE path = ${path}
      `

      yield* sql`
        INSERT INTO project_directories (path, identity)
        SELECT ${destination}, identity FROM project_directories WHERE path = ${source}
        ON CONFLICT (path) DO NOTHING
      `

      yield* sql`
        DELETE FROM project_directories WHERE path = ${source}
          AND NOT EXISTS (SELECT 1 FROM threads WHERE COALESCE(project, cwd) = project_directories.path)
      `

      yield* sql`
        INSERT INTO projects (path) VALUES (${destination})
        ON CONFLICT (path) DO UPDATE SET removed_at = NULL
      `

      yield* sql`INSERT INTO projects (path) VALUES (${source}) ON CONFLICT DO NOTHING`
    },
    sql.withTransaction,
    Effect.mapError(onUpdateError),
  )
}
