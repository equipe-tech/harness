import type { BoardTaskId, ObjectiveId } from '@harness/contracts/board'
import type { BoardAttention, BoardStop } from '@harness/contracts/board-view'
import type { RoomId, ThreadId } from '@harness/contracts/ids'
import type { RoomChannel } from '@harness/contracts/room'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { activeGuaranteeSql, boardReaders } from './board-access.ts'
import { stoppedTasks } from './board-stopped-tasks.ts'
import { teamLimits } from './team-limit.ts'

type Sql = SqlClient.SqlClient

type Ownership = { readonly owner: ThreadId; readonly stopped?: BoardStop | undefined }

const boardAttention = (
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
  readonly threads: ReadonlySet<ThreadId>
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
    readonly unreviewed: number
  }>`
    SELECT b.room, b.group_id AS "group", b.objective, MIN(t.id) AS member, EXISTS (
      SELECT 1 FROM board_reviewers a WHERE a.objective=b.objective
        AND a.reviewer IS NULL AND ${sql.literal(activeGuaranteeSql)}
    ) AS unreviewed
    ${boardReaders(sql)} ${affected ? sql`AND b.room IN ${sql.in([...affected])}` : sql``}
    GROUP BY b.room
  `

  const owners = yield* boardOwners(
    sql,
    boards.map(({ objective }) => objective),
  )

  const limits = yield* teamLimits(
    sql,
    boards.map(({ room }) => room),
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

    const limit = limits.get(room)

    return { group, project, board: { room, member, attention, ...(limit && { limit }) } }
  })

  const observed = new Map(
    boards.map(({ room, objective }): [RoomId, ObservedBoard] => [
      room,
      {
        objective,
        threads: new Set([
          ...(owners.get(objective)?.map(({ owner }) => owner) ?? []),
          ...(limits.get(room)?.members.map(({ thread }) => thread) ?? []),
        ]),
      },
    ]),
  )

  return { rows, observed }
})
