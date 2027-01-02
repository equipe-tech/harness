import { expect, test } from 'bun:test'

import type { BoardTarget } from '@harness/contracts/board-view'
import { RoomId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Query } from 'effect/ui'

import type { BoardPage, WatchBoard } from '../queries/WatchBoard.ts'
import { openedBoard, parserTask, releaseBoard } from './board-page.fixture.ts'
import { boardState } from './board-state.ts'

const { room, member } = releaseBoard
const scope = { project: '/work', group: 'release', room, member }
const off = { _tag: 'Off' as const }

const state = (wanted: BoardTarget, held: BoardTarget, page: BoardPage, waiting = false) =>
  boardState(wanted, AsyncResult.success({ target: held, page }, { waiting }))

test.each([
  ['project', { ...scope, project: '/other' }],
  ['group', { ...scope, group: 'other' }],
  ['room', { ...scope, room: RoomId.make('replacement') }],
  ['member', { ...scope, member: ThreadId.make('web') }],
])('a page of another %s is never shown', (_, held) => {
  expect(state(scope, held, openedBoard(), true)).toEqual({ _tag: 'Loading' })
})

test('the page stays while the details of another task load', () => {
  const page = openedBoard()

  expect(state({ ...scope, task: parserTask }, scope, page, true)).toEqual({ _tag: 'Opened', page })
})

test('an ended watch empties the Board and Off closes it, only for the exact request', () => {
  const ended = { _tag: 'Ended' as const }
  const task = { ...scope, task: parserTask }

  expect(state(scope, scope, off)).toEqual({ _tag: 'Closed' })
  expect(state(scope, scope, off, true)).toEqual({ _tag: 'Loading' })
  expect(state(task, scope, off)).toEqual({ _tag: 'Loading' })
  expect(state(scope, scope, ended)).toEqual({ _tag: 'Empty' })
  expect(state(scope, scope, ended, true)).toEqual({ _tag: 'Loading' })
  expect(state(task, scope, ended)).toEqual({ _tag: 'Loading' })
})

test('a refusal replaces the page', () => {
  const refused: Query.Result<typeof WatchBoard> = AsyncResult.failure(
    Cause.fail(new WorkspaceError({ reason: 'ServerOutdated' })),
  )

  expect(boardState(scope, refused)).toEqual({ _tag: 'Failed', reason: 'ServerOutdated' })
  expect(boardState(scope, AsyncResult.initial())).toEqual({ _tag: 'Loading' })
})
