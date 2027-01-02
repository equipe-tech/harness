import { BoardTaskId } from '@harness/contracts/board'
import type { BoardChannel, BoardTaskRow } from '@harness/contracts/board-view'
import { RoomId, ThreadId } from '@harness/contracts/ids'

import type { OpenedBoard } from './services/BoardWatch.ts'

export const parserTask = BoardTaskId.make('task:parser')

export const releaseBoard: BoardChannel = {
  room: RoomId.make('board'),
  member: ThreadId.make('api'),
  attention: [],
}

export const boardTask = (
  name: string,
  state: BoardTaskRow['state'] = { _tag: 'Open' },
  change: Partial<BoardTaskRow> = {},
): BoardTaskRow => ({
  id: BoardTaskId.make(name),
  title: name,
  ready: false,
  state,
  ...change,
})

export const claimedParser = boardTask(
  'Port the parser',
  { _tag: 'Claimed', member: releaseBoard.member },
  { id: parserTask },
)

export const openedBoard = (change: Partial<OpenedBoard> = {}): OpenedBoard => ({
  _tag: 'Opened',
  room: releaseBoard.room,
  open: [claimedParser],
  finished: { tasks: [] },
  ...change,
})
