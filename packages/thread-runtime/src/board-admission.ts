import type { RoomId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

type BoardTarget =
  | { readonly project: string; readonly group: string }
  | { readonly thread: ThreadId }
  | { readonly room: RoomId }

const boardTarget = (sql: SqlClient.SqlClient, target: BoardTarget) => {
  if ('room' in target) {
    return sql`room = ${target.room}`
  }

  if ('thread' in target) {
    return sql`(project, group_id) = (
      SELECT COALESCE(project, cwd), json_extract(thread_group, '$.id')
      FROM threads WHERE id = ${target.thread} AND coordinator IS NULL AND json_valid(thread_group)
    )`
  }

  return sql`project = ${target.project} AND group_id = ${target.group}`
}

export const requireUnprotectedGroup = Effect.fnUntraced(
  function* (
    sql: SqlClient.SqlClient,
    target: BoardTarget,
    reason: 'InvalidSettings' | 'Unauthorized' = 'InvalidSettings',
  ) {
    const [installed] = yield* sql`
      SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'team_boards'
    `

    if (installed) {
      const [board] = yield* sql`SELECT 1 FROM team_boards WHERE ${boardTarget(sql, target)}`

      if (board) {
        return yield* new WorkspaceError({ reason })
      }
    }
  },
  Effect.catchTag('SqlError', () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))),
)
