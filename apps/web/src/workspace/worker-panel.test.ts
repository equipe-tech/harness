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
  openedOverview,
  openedPreview,
  openedRoom,
  openedSideChat,
  openedWorker,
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
