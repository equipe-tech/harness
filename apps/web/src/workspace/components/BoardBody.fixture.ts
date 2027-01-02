import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { releaseBoard } from '../board-page.fixture.ts'
import { boardChoice } from '../board-state.ts'
import type { BoardView } from '../board-state.ts'

export const api: ThreadSummary = {
  id: releaseBoard.member,
  title: 'API',
  group: { id: 'release', name: 'Release' },
  status: 'Idle',
  provider: 'Codex',
  project: '/work',
  projectName: 'Work',
  lastActivityAt: null,
}

export const web: ThreadSummary = { ...api, id: ThreadId.make('web'), title: 'Web' }

export const boardScope = { key: '["/work","release"]', room: releaseBoard.room }

export const boardView = (
  state: BoardView['state'],
  choice: Partial<BoardView['choice']> = {},
  change: Partial<BoardView> = {},
): BoardView => ({
  scope: boardScope,
  state,
  choice: { ...boardChoice(null, boardScope), ...choice },
  members: [api, web],
  threads: [api, web],
  selected: null,
  focusedRow: null,
  ...change,
})
