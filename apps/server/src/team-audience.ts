import type { TeamAudience } from '@harness/contracts/board-view'
import type { RoomId } from '@harness/contracts/ids'
import { RoomError } from '@harness/contracts/room'
import type { RoomSummary } from '@harness/contracts/room'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

type Sql = SqlClient.SqlClient

const undelivered = (sql: Sql, room: RoomId) => sql<{ readonly count: number }>`
  SELECT count(*) AS count FROM board_reports p JOIN board_objectives o ON o.id = p.objective
  WHERE o.room = ${room} AND NOT EXISTS (
    SELECT 1 FROM board_report_receipts d
    WHERE d.objective = p.objective AND d.revision = p.revision
  )
`

export const teamAudience = Effect.fnUntraced(function* (
  sql: Sql,
  { project, group }: RoomSummary,
) {
  const [board] = yield* sql<Omit<TeamAudience, 'readers' | 'reports'>>`
    SELECT room,
      (SELECT COALESCE(MAX(sequence), 0) FROM room_posts p WHERE p.room = b.room) AS posts,
      (SELECT count(*) FROM board_tasks t JOIN board_objectives o ON o.id = t.objective
        WHERE o.room = b.room AND t.finished IS NULL) AS openTasks
    FROM team_boards b WHERE project = ${project} AND group_id = ${group}
  `

  if (!board) {
    return yield* new RoomError({ reason: 'Off' })
  }

  const readers = yield* sql<TeamAudience['readers'][number]>`
    SELECT t.id AS thread, t.title FROM room_members m JOIN threads t ON t.id = m.thread_id
    WHERE m.room = ${board.room} ORDER BY t.title, t.id
  `

  const [reports] = yield* undelivered(sql, board.room)

  return { ...board, readers, reports: reports?.count ?? 0 }
})
