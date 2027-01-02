import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'

import { releaseBoard } from './board-page.fixture.ts'
import { channelBoard, stoppedOwners, urgentReason } from './channel-attention.ts'

const release = { project: '/work', group: 'release' }
const api = ThreadId.make('api')
const web = ThreadId.make('web')
const stopped = { thread: api, reason: 'Stopped' as const }
const unreviewed = { reason: 'Reviewer' as const }

test('only the exact group with a Board has a channel', () => {
  const rooms = [
    { ...release, board: releaseBoard },
    { project: '/other', group: 'release' },
  ]

  expect(channelBoard(rooms, release)).toBe(releaseBoard)
  expect(channelBoard(rooms, { project: '/other', group: 'release' })).toBeUndefined()
  expect(channelBoard(rooms, { project: '/work', group: 'test' })).toBeUndefined()
  expect(channelBoard(undefined, release)).toBeUndefined()
})

test('a missing reviewer comes before a stopped task in either order', () => {
  expect(urgentReason([stopped, unreviewed])).toBe('Reviewer')
  expect(urgentReason([unreviewed, stopped])).toBe('Reviewer')
  expect(urgentReason([stopped])).toBe('Stopped')
  expect(urgentReason([])).toBeUndefined()
})

test('the owners of stopped tasks are marked in every group, and a missing reviewer marks none', () => {
  const rooms = [
    { ...release, board: { ...releaseBoard, attention: [unreviewed, stopped] } },
    { project: '/work', group: 'plain' },
    {
      project: '/work',
      group: 'web',
      board: { ...releaseBoard, attention: [{ thread: web, reason: 'Stopped' as const }] },
    },
  ]

  expect(stoppedOwners(rooms)).toEqual(new Set([api, web]))
  expect(stoppedOwners(undefined)).toEqual(new Set())
})
