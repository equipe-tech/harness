import {
  coordinationAccessSql,
  coordinationBindings,
} from '@harness/agent-loop/coordination-append'
import { boardName, planBoardName, workBoardName } from '@harness/agent-loop/thread-coordination'
import type {
  CoordinationAccess,
  ThreadCoordination,
} from '@harness/agent-loop/thread-coordination'
import { toolOutputLimit } from '@harness/agent-loop/tool-output'
import { ToolFailure } from '@harness/agent-loop/tool-registry'
import { BoardRead } from '@harness/contracts/board'
import type { BoardError, BoardPage, BoardSnapshot } from '@harness/contracts/board'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import type { Rooms } from './rooms.ts'
import type { makeTeamBoard } from './team-board.ts'

type Coordination = ThreadCoordination['Service']

const messages = {
  InvalidInput: 'Pass only the documented planning arguments.',
  Denied:
    'This run cannot plan this team. Do not substitute another group or ask for permission yourself.',
  RoomOff:
    'This group has no active Room. Only the user can turn it on. Leave the group unchanged.',
  Conflict:
    'This request already has a different goal or plan. Keep the approved goal and criteria.',
  Changed:
    'The audience or revision changed. Read the Board again, or wait for a fresh user request before forming a team.',
  Limit: 'The team limit was reached. Do not open another objective to retry.',
  NotFound: 'Task not found. Read the Board again.',
  NotReady: 'This task cannot be replanned now. Read the Board again.',
  InvalidDependency: 'Use tasks from this plan and avoid circular prerequisites.',
  NotOwner: 'This attempt belongs to another member or run.',
  Busy: 'Work is still outstanding. Do not assume it stopped.',
  Unavailable: 'Board access failed. Check the current plan before retrying a change.',
} satisfies Record<BoardError['reason'], string>

export const planningFailure = ({ reason }: BoardError) =>
  new ToolFailure({ message: messages[reason] })

const decodeRead = Schema.decodeUnknownEffect(BoardRead, { onExcessProperty: 'error' })

const serializePage = (board: BoardSnapshot, start: number, end: number) => {
  if (start === 0 && end === board.tasks.length) {
    return JSON.stringify(board)
  }

  const tasks = board.tasks.slice(start, end)
  const ids = new Set(tasks.map(({ id }) => id))

  return JSON.stringify({
    ...board,
    tasks,
    ready: board.ready.filter((id) => ids.has(id)),
    ...(end < board.tasks.length && { next: { revision: board.revision, offset: end } }),
  } satisfies BoardPage)
}

const boardPage = (board: BoardSnapshot, cursor: BoardPage['next']) => {
  if (cursor && cursor.revision !== board.revision) {
    return Effect.fail(new ToolFailure({ message: messages.Changed }))
  }

  if (cursor && cursor.offset >= board.tasks.length) {
    return Effect.fail(new ToolFailure({ message: messages.InvalidInput }))
  }

  const start = cursor?.offset ?? 0
  let low = start + 1
  let high = board.tasks.length
  let end = high
  let content: string | undefined

  do {
    const json = serializePage(board, start, end)

    if (Buffer.byteLength(json) <= toolOutputLimit) {
      content = json

      low = end + 1
    } else {
      high = end - 1
    }

    end = Math.floor((low + high) / 2)
  } while (low <= high)

  return content
    ? Effect.succeed(content)
    : Effect.fail(new ToolFailure({ message: 'A Board entry is too large for one page.' }))
}

export const coordinationAccess =
  (reader: SqlClient.SqlClient, planning: boolean): Coordination['allowed'] =>
  (source, run) =>
    reader
      .unsafe<{ readonly access: CoordinationAccess }>(
        `SELECT CASE
        WHEN NOT EXISTS (SELECT 1 FROM room_members WHERE thread_id = ?) THEN 'Requests'
        WHEN ? AND EXISTS (
          SELECT 1 FROM board_runs b JOIN board_objectives o ON o.id = b.objective
          JOIN room_members m ON m.room = o.room AND m.thread_id = b.thread_id
          WHERE b.thread_id = ? AND b.run_id = ? AND b.revoked = 0
        ) THEN 'Board'
        ELSE 'Room' END AS access
       WHERE EXISTS (${coordinationAccessSql})`,
        [
          source,
          Number(planning),
          source,
          run,
          ...coordinationBindings({ coordination: { source } }),
        ],
      )
      .pipe(Effect.match({ onFailure: () => false, onSuccess: ([row]) => row?.access ?? false }))

export const boardPlanning = (
  board: Effect.Success<ReturnType<typeof makeTeamBoard>>,
  rooms: Rooms['Service'],
) => {
  const openTeam: NonNullable<Coordination['openTeam']> = (identity, goal) =>
    identity.nested
      ? Effect.fail(new ToolFailure({ message: messages.Denied }))
      : board.openTeam(identity, goal).pipe(
          Effect.tap((reply) => (reply._tag === 'Opened' ? rooms.requestRefresh : Effect.void)),
          Effect.mapError(planningFailure),
        )

  const recoverAttempt: NonNullable<Coordination['recoverAttempt']> = (identity, command) =>
    board.recoverAttempt(identity, command).pipe(Effect.mapError(planningFailure))

  const execute: Coordination['execute'] = Effect.fnUntraced(function* (identity, name, args) {
    if (
      identity.nested ||
      (name !== planBoardName && name !== boardName && name !== workBoardName)
    ) {
      return yield* new ToolFailure({ message: messages.InvalidInput })
    }

    const input =
      name === boardName
        ? yield* decodeRead(args).pipe(
            Effect.mapError(() => new ToolFailure({ message: messages.InvalidInput })),
          )
        : undefined

    const result = yield* board
      .planning(identity, name === boardName ? undefined : args, name === workBoardName)
      .pipe(Effect.mapError(planningFailure))

    return 'tasks' in result ? yield* boardPage(result, input?.cursor) : JSON.stringify(result)
  })

  return { openTeam, recoverAttempt, execute }
}
