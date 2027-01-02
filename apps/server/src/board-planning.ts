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
import { quotedJson } from '@harness/contracts/quoted-text'
import { Array, Effect, Result, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { activeGuaranteeSql } from './board-access.ts'
import { isFinished } from './board-tasks.ts'
import type { Rooms } from './rooms.ts'
import type { makeTeamBoard } from './team-board.ts'

type Coordination = ThreadCoordination['Service']

const messages = {
  InvalidInput: 'Pass only the documented planning arguments.',
  Denied:
    'This run cannot make this change to the Board. Do not substitute another group or ask for permission yourself.',
  RoomOff:
    'This group has no active Room. Only the user can turn it on. Leave the group unchanged.',
  Conflict: 'This request was already used for a different change. Read the Board again.',
  Changed: 'This changed after you read it. Apply your change to the current state.',
  Limit: 'The limit of this run or Board was reached. Finish or cancel work before adding more.',
  NotFound: 'Task not found. Read the Board again.',
  NotReady: 'The task is not in a state that allows this.',
  InvalidDependency:
    'Use tasks of this Board that were not cancelled, or names of this call, without a cycle.',
  NotOwner: 'This task is held by another member or under another attempt.',
  Busy: 'Work is still outstanding. Do not assume it stopped.',
  Uncertain:
    'Part of the work has no confirmed result. Check the real state, then Claim your own task again by ID. The new attempt can complete or release it.',
  HasDependents:
    'Other tasks depend on this one. Pass replacedBy with the task IDs that they need instead, or [] to free them.',
  GuaranteeActive:
    'This Board already has an active guarantee. Deliver it, or ask the user to change or end it with Criteria.',
  Stopped:
    'The user stopped this member. Continue without it, or tell the user what you need from it. Once the user has written to you after the stop, invite_peers can ask to resume it.',
  KeptStopped: 'The user chose to keep these members stopped. Continue without them.',
  AlreadyStarted:
    'This run already started these agents. Read their status instead of starting them again.',
  Unavailable: 'Board access failed. Check the current plan before retrying a change.',
} satisfies Record<BoardError['reason'], string>

export const planningFailure = ({ reason, work = [], task }: BoardError) =>
  new ToolFailure({
    message: [
      messages[reason],
      ...(work.length ? [`Outstanding: ${work.join('; ')}.`] : []),
      ...(task ? [`Current task: ${quotedJson(task)}`] : []),
    ].join(' '),
  })

const decodeRead = Schema.decodeUnknownEffect(BoardRead, { onExcessProperty: 'error' })

const serializePage = (board: BoardSnapshot, start: number, end: number) => {
  if (start === 0 && end === board.tasks.length) {
    return quotedJson(board)
  }

  const tasks = board.tasks.slice(start, end)
  const ids = new Set(tasks.map(({ id }) => id))

  return quotedJson({
    ...board,
    tasks,
    ready: board.ready.filter((id) => ids.has(id)),
    stopped: board.stopped.filter((id) => ids.has(id)),
    ...(end < board.tasks.length && { next: { revision: board.revision, offset: end } }),
  } satisfies BoardPage)
}

const boardPage = (saved: BoardSnapshot, cursor: BoardPage['next']) => {
  const [open, finished] = Array.partition(saved.tasks, (task) =>
    isFinished(task) ? Result.succeed(task) : Result.fail(task),
  )

  const board = { ...saved, tasks: [...open, ...finished] }

  if (cursor && cursor.revision !== board.revision) {
    return Effect.fail(new ToolFailure({ message: 'The Board changed. Restart with {}.' }))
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
        WHEN ? THEN COALESCE((
          SELECT CASE WHEN a.reviewer = m.thread_id AND ${activeGuaranteeSql}
            THEN 'Review' ELSE 'Board' END
          FROM room_members m JOIN team_boards b USING(room)
          LEFT JOIN board_reviewers a ON a.objective = b.objective WHERE m.thread_id = ? AND NOT EXISTS (
            SELECT 1 FROM board_runs r WHERE r.thread_id = m.thread_id AND r.run_id = ? AND r.revoked = 1
          )
        ), 'Room')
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
  const openTeam: NonNullable<Coordination['openTeam']> = (identity, opening) =>
    identity.nested
      ? Effect.fail(new ToolFailure({ message: messages.Denied }))
      : board.openTeam(identity, opening).pipe(
          Effect.tap((reply) => (reply._tag === 'Opened' ? rooms.requestRefresh : Effect.void)),
          Effect.mapError(planningFailure),
        )

  const recoverAttempt: NonNullable<Coordination['recoverAttempt']> = (identity, command) =>
    board.recoverAttempt(identity, command).pipe(Effect.mapError(planningFailure))

  const changeCriteria: NonNullable<Coordination['changeCriteria']> = (identity, command) =>
    board.changeCriteria(identity, command).pipe(Effect.mapError(planningFailure))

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

    return 'tasks' in result ? yield* boardPage(result, input?.cursor) : quotedJson(result)
  })

  return { openTeam, recoverAttempt, changeCriteria, execute }
}
