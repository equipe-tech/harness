import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

type BoardTarget =
  | { readonly project: string; readonly group: string }
  | { readonly thread: ThreadId }

const boardTarget = (sql: SqlClient.SqlClient, target: BoardTarget) => {
  if ('thread' in target) {
    return sql`(project, group_id) = (
      SELECT COALESCE(project, cwd), json_extract(thread_group, '$.id')
      FROM threads WHERE id = ${target.thread} AND coordinator IS NULL AND json_valid(thread_group)
    )`
  }

  return sql`project = ${target.project} AND group_id = ${target.group}`
}

const server = crypto.randomUUID()

export const installBoardReservations = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  yield* sql`CREATE TABLE IF NOT EXISTS board_reservations (
    thread_id TEXT PRIMARY KEY NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('Delete', 'Restore')),
    server TEXT NOT NULL
  ) STRICT, WITHOUT ROWID`

  yield* sql`DELETE FROM board_reservations WHERE server <> ${server}`

  yield* sql`CREATE VIEW IF NOT EXISTS board_holders AS
    SELECT id, COALESCE(project, cwd) AS project,
      CASE WHEN json_valid(thread_group) THEN json_extract(thread_group, '$.id') END AS group_id,
      action IS 'Restore' AS restoring
    FROM threads LEFT JOIN board_reservations ON thread_id = id
    WHERE coordinator IS NULL AND action IS NOT 'Delete'`
})

const boardInstalled = (sql: SqlClient.SqlClient) => sql`
  SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'team_boards'
`

const unavailable = () => Effect.fail(new WorkspaceError({ reason: 'Unavailable' }))

export const reserveBoardChange = (
  sql: SqlClient.SqlClient,
  thread: ThreadId,
  action: 'Delete' | 'Restore',
) => {
  const reserve = Effect.gen(function* () {
    if (!(yield* boardInstalled(sql)).length) {
      return false
    }

    const rows = yield* sql`
      INSERT INTO board_reservations (thread_id, action, server)
      VALUES (${thread}, ${action}, ${server})
      ON CONFLICT DO NOTHING RETURNING thread_id
    `

    if (!rows.length) {
      return yield* new WorkspaceError({ reason: 'Busy' })
    }

    const [denied] = yield* sql`
      SELECT 1 FROM team_boards WHERE ${boardTarget(sql, { thread })}
        AND (${action} = 'Restore' OR NOT EXISTS (SELECT 1 FROM board_holders h
          WHERE h.project = team_boards.project AND h.group_id = team_boards.group_id))
    `

    if (denied) {
      return yield* new WorkspaceError({ reason: 'InvalidSettings' })
    }

    return true
  })

  return Effect.acquireRelease(
    sql.withTransaction(reserve).pipe(Effect.catchTag('SqlError', unavailable)),
    (reserved) =>
      reserved
        ? sql`DELETE FROM board_reservations WHERE thread_id = ${thread} AND server = ${server}`.pipe(
            Effect.catch(() =>
              Effect.logWarning('Could not release a Board reservation.', { thread, action }),
            ),
          )
        : Effect.void,
  )
}

export const requireUnprotectedGroup = Effect.fnUntraced(
  function* (
    sql: SqlClient.SqlClient,
    target: BoardTarget,
    reason: 'InvalidSettings' | 'Unauthorized' = 'InvalidSettings',
  ) {
    const [installed] = yield* boardInstalled(sql)

    if (installed) {
      const [board] = yield* sql`SELECT 1 FROM team_boards WHERE ${boardTarget(sql, target)}`

      if (board) {
        return yield* new WorkspaceError({ reason })
      }
    }
  },
  Effect.catchTag('SqlError', unavailable),
)
