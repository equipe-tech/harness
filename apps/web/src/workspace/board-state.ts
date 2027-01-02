import type { BoardTarget } from '@harness/contracts/board-view'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Equal, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Query } from 'effect/ui'

import type { AppModel } from '../app-state.ts'
import type { WatchBoard } from '../queries/WatchBoard.ts'
import { channelBoard } from './channel-attention.ts'
import { onScreenBoard, roomKey } from './room-panel.ts'
import type { BoardChoice, BoardScope } from './room-panel.ts'
import type { OpenedBoard } from './services/BoardWatch.ts'

type BoardState =
  | { readonly _tag: 'Loading' | 'Empty' | 'Closed' }
  | { readonly _tag: 'Failed'; readonly reason: WorkspaceError['reason'] }
  | { readonly _tag: 'Opened'; readonly page: OpenedBoard }

export type BoardView = {
  readonly scope: BoardScope
  readonly state: BoardState
  readonly choice: BoardChoice | null
  readonly members: ReadonlyArray<ThreadSummary>
  readonly threads: Workspace['threads']
  readonly selected: ThreadId | null
  readonly focusedRow: string | null
}

export const boardChoice = (choice: BoardChoice | null, { key, room }: BoardScope): BoardChoice =>
  choice?.key === key && choice.room === room
    ? choice
    : { key, room, task: null, finished: false, older: null, loading: 'Idle' }

type State = Pick<AppModel, 'workerPanel' | 'inboxOpen' | 'settings' | 'rooms'>

export const boardTarget = (state: State, rooms: Workspace['rooms']): BoardTarget | undefined => {
  const target = onScreenBoard(state)
  const board = target && channelBoard(rooms, target)

  if (!target || !board) {
    return undefined
  }

  const { room, member } = board
  const { task } = boardChoice(state.rooms.board, { key: roomKey(target), room })

  return { ...target, room, member, ...(task && { task }) }
}

const sameReader = (held: BoardTarget, wanted: BoardTarget) =>
  held.project === wanted.project &&
  held.group === wanted.group &&
  held.room === wanted.room &&
  held.member === wanted.member

export const boardState = (
  wanted: BoardTarget,
  result: Query.Result<typeof WatchBoard>,
): BoardState => {
  if (AsyncResult.isFailure(result) && !result.waiting) {
    const { reason } = Option.getOrElse(AsyncResult.error(result), () => ({
      reason: 'Unavailable' as const,
    }))

    return { _tag: 'Failed', reason }
  }

  if (!AsyncResult.isSuccess(result) || !sameReader(result.value.target, wanted)) {
    return { _tag: 'Loading' }
  }

  const { page, target } = result.value

  if (page._tag === 'Opened') {
    return { _tag: 'Opened', page }
  }

  if (result.waiting || !Equal.equals(target, wanted)) {
    return { _tag: 'Loading' }
  }

  return { _tag: page._tag === 'Ended' ? 'Empty' : 'Closed' }
}
