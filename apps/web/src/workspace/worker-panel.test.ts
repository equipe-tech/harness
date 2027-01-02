import { expect, test } from 'bun:test'

import { ThreadId, ToolCallId } from '@harness/contracts/ids'

import {
  closedPanel,
  closedPreview,
  closedWorkerPanel,
  composerFocus,
  composerOwner,
  leftRoom,
  leftSideChat,
  openedChannel,
  openedOverview,
  openedPreview,
  openedRoom,
  openedSideChat,
  openedWorker,
  returnedPanel,
  shownBoard,
  shownChannel,
  shownRoom,
} from './worker-panel.ts'

const preview = { toolCallId: ToolCallId.make('ask'), question: 0, option: 'Side' }

test('returns to the open worker when its preview closes', () => {
  const worker = openedWorker(closedWorkerPanel, ThreadId.make('worker'))
  const docked = openedPreview(openedPreview(worker, preview), { ...preview, option: 'Tabs' })

  expect(closedPreview(docked)).toEqual(worker)
})

test('closes a panel that only the preview opened', () => {
  expect(closedPreview(openedPreview(closedWorkerPanel, preview)).open).toBe(false)
})

test('a room takes the keys without focusing the editor or leaving its owner on another tab', () => {
  const parent = ThreadId.make('parent')
  const side = openedSideChat(closedWorkerPanel, { parent, id: ThreadId.make('side') })
  const room = openedRoom({ ...side, maximized: true }, { project: '/work', group: 'release' })

  expect(shownRoom(room)).toEqual({ project: '/work', group: 'release' })
  expect(room.maximized).toBe(false)
  expect(composerFocus(room, 'Room')).toEqual({ owns: true, claims: false })
  expect(composerOwner(leftSideChat(room, ThreadId.make('side')))).toBe('Room')
  expect(closedPanel(room).sidePlaces[parent]?.composer).toBe('Parent')
  expect(composerOwner(openedOverview(room))).toBe('Parent')
  expect(composerOwner(leftRoom(room))).toBe('Parent')
  expect(shownRoom(leftRoom(room))).toBeNull()
})

const release = { project: '/work', group: 'release' }
const board = openedChannel(closedWorkerPanel, release, 'Board')
const api = ThreadId.make('api')
const wide = { overlaid: false, waiting: false }

test('a channel opens on the last of Room and Board, whatever else the panel showed meanwhile', () => {
  const reopened = openedChannel(closedPanel(leftRoom(openedOverview(board))), release)

  expect(shownBoard(reopened)).toEqual(release)
  expect(shownBoard(openedChannel(openedRoom(board, release), release))).toEqual(release)
  expect(shownRoom(openedChannel(openedChannel(board, release, 'Room'), release))).toEqual(release)
  expect(shownRoom(openedChannel(closedWorkerPanel, release))).toEqual(release)
})

test('the thread keeps the composer on the Board, and the Room takes it back', () => {
  expect(composerOwner(board)).toBe('Parent')
  expect(composerOwner(openedChannel(board, release, 'Room'))).toBe('Room')
  expect(shownRoom(board)).toBeNull()
})

test('another member keeps the open tab beside a wide thread and uncovers a narrow one', () => {
  const room = openedChannel(board, release, 'Room')

  expect(shownBoard(returnedPanel(board, api, { ...wide, room: release }))).toEqual(release)
  expect(shownRoom(returnedPanel(room, api, { ...wide, room: release }))).toEqual(release)

  const narrow = returnedPanel(board, api, { ...wide, overlaid: true, room: release })

  expect(narrow.open).toBe(false)
  expect(shownBoard(openedChannel(narrow, release))).toEqual(release)
  expect(shownChannel(returnedPanel(board, api, { ...wide, room: null }))).toBeNull()
})

test('leaving the channel closes an open Board and forgets one behind a preview', () => {
  expect(leftRoom(board)).toMatchObject({ open: false, room: null })
  expect(closedPreview(leftRoom(openedPreview(board, preview))).open).toBe(false)
  expect(shownBoard(closedPreview(openedPreview(board, preview)))).toEqual(release)
})

test('a maximized channel stays maximized across its tabs and not for another group', () => {
  const maximized = { ...board, maximized: true }

  expect(openedChannel(maximized, release, 'Room').maximized).toBe(true)
  expect(openedChannel(maximized, { ...release, group: 'other' }).maximized).toBe(false)
  expect(openedChannel(openedOverview(maximized), release).maximized).toBe(false)
})
