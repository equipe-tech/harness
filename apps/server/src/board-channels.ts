import type { BoardTaskId, ObjectiveId } from '@harness/contracts/board'
import type { BoardAttention, BoardStop } from '@harness/contracts/board-view'
import type { RoomId, ThreadId } from '@harness/contracts/ids'
import type { RoomChannel } from '@harness/contracts/room'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { stoppedTasks } from './board-stopped-tasks.ts'

type Sql = SqlClient.SqlClient

export const boardReaders = (sql: Sql) => sql`
  FROM team_boards b JOIN rooms r ON r.id=b.room AND r.project=b.project AND r.group_id=b.group_id
  JOIN board_objectives o ON o.room=b.room
  JOIN room_members m ON m.room=b.room JOIN threads t ON t.id=m.thread_id
  WHERE t.side_access IS NULL AND t.read_only=0
    AND NOT EXISTS (SELECT 1 FROM projects WHERE path=b.project AND removed_at IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id=t.id)
    AND NOT EXISTS (SELECT 1 FROM agent_thread_starts WHERE id=t.id AND request_digest IS NOT NULL)
`

type Ownership = { readonly owner: ThreadId; readonly stopped?: BoardStop | undefined }

export const boardAttention = (
  unreviewed: boolean,
  owners: ReadonlyArray<Ownership>,
): ReadonlyArray<BoardAttention> => [
  ...(unreviewed ? [{ reason: 'Reviewer' as const }] : []),
  ...owners.flatMap(({ owner, stopped }) =>
    stopped === 'Unexpected' ? [{ reason: 'Stopped' as const, thread: owner }] : [],
  ),
]

const boardOwners = Effect.fnUntraced(function* (sql: Sql, objectives: ReadonlyArray<ObjectiveId>) {
  if (!objectives.length) {
    return new Map<ObjectiveId, ReadonlyArray<Ownership>>()
  }

  const owned = yield* sql<{
    readonly task: BoardTaskId
    readonly objective: ObjectiveId
    readonly owner: ThreadId
  }>`
    SELECT id AS task, objective, owner FROM board_tasks
    WHERE objective IN ${sql.in(objectives)} AND finished IS NULL AND owner IS NOT NULL
    ORDER BY objective, position
  `

  const stopped = yield* stoppedTasks(sql, objectives)

  return Map.groupBy(
    owned.map(({ task, ...row }) => ({ ...row, stopped: stopped.get(task) })),
    ({ objective }) => objective,
  )
})

export type ObservedBoard = {
  readonly objective: ObjectiveId
  readonly origin: ThreadId
  readonly owners: ReadonlySet<ThreadId>
}

export const boardChannels = Effect.fnUntraced(function* (
  sql: Sql,
  summaries: ReadonlyArray<RoomChannel>,
  affected?: ReadonlySet<RoomId>,
) {
  const boards = yield* sql<{
    readonly room: RoomId
    readonly group: string
    readonly member: ThreadId
    readonly objective: ObjectiveId
    readonly origin: ThreadId
    readonly unreviewed: number
  }>`
    SELECT b.room, b.group_id AS "group", o.id AS objective, o.origin, MIN(t.id) AS member, EXISTS (
      SELECT 1 FROM board_reviewers a WHERE a.objective=o.id
        AND a.criteria IS NOT NULL AND a.reviewer IS NULL AND a.sealed_revision IS NULL
    ) AS unreviewed
    ${boardReaders(sql)} ${affected ? sql`AND b.room IN ${sql.in([...affected])}` : sql``}
    GROUP BY b.room
  `

  const owners = yield* boardOwners(
    sql,
    boards.map(({ objective }) => objective),
  )

  const byGroup = new Map(boards.map((board) => [board.group, board]))

  const rows = summaries.map((summary): RoomChannel => {
    const { group, project } = summary
    const found = byGroup.get(group)

    if (!found) {
      return summary.board && affected?.has(summary.board.room) ? { group, project } : summary
    }

    const { member, objective, room, unreviewed } = found
    const attention = boardAttention(unreviewed === 1, owners.get(objective) ?? [])

    return { group, project, board: { room, member, attention } }
  })

  const observed = new Map(
    boards.map(({ room, objective, origin }): [RoomId, ObservedBoard] => [
      room,
      { objective, origin, owners: new Set(owners.get(objective)?.map(({ owner }) => owner)) },
    ]),
  )

  return { rows, observed }
})
