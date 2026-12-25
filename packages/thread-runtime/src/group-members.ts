import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export const invalidMembers = () => new WorkspaceError({ reason: 'InvalidSettings' })

export const requireMembers = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  project: string,
  ids: ReadonlyArray<ThreadId>,
) {
  const members = yield* sql<{ readonly id: ThreadId; readonly groupId: string | null }>`
    SELECT id, json_extract(thread_group, '$.id') AS groupId
    FROM threads WHERE id IN ${sql.in(ids)} AND coordinator IS NULL
      AND COALESCE(project, cwd) = ${project} AND archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM thread_starts s WHERE s.id = threads.id)
  `

  if (members.length !== ids.length) {
    return yield* invalidMembers()
  }

  return members
})
