import { expect, test } from 'bun:test'

import type { RoomBudget } from '@harness/contracts/room'

import { openPage, roomId } from '../room-posts.fixture.ts'
import { roomPause, roomPauseTime, roomTimeFormat } from './room-budget.ts'

const page = openPage({ room: roomId, posts: [], hasOlder: false, total: 0 })
const counted: RoomBudget = { preset: 'interactive', used: 32, limit: 32 }
const timed: RoomBudget = { preset: 'autonomous', used: 31, limit: 512, deadline: 1000 }

const watched = (budget: RoomBudget, collaboration = true) => ({
  ...page,
  settings: { collaboration, budget },
})

test('a missing budget and disabled collaboration hide pause controls', () => {
  expect(roomPause(page, 1000)).toBeUndefined()
  expect(roomPause(watched(counted, false), 1000)).toBeUndefined()
})

test('the last run pauses the room even without a clock', () => {
  expect(roomPause(watched({ ...counted, used: 31 }), 1000)?.paused).toBeNull()
  expect(roomPause(watched(counted), 1000)?.paused).toBe('Count')
  expect(roomPause(watched(counted), null)?.paused).toBe('Count')
})

test('a known deadline takes precedence over the count from its first instant', () => {
  expect(roomPause(watched(timed), null)?.paused).toBeNull()
  expect(roomPause(watched(timed), 999)?.paused).toBeNull()
  expect(roomPause(watched(timed), 1000)?.paused).toBe('Deadline')
  expect(roomPause(watched({ ...timed, used: 512 }), 1001)?.paused).toBe('Deadline')
})

test('the clock names the calendar date even when a seven-day choice ends on the same weekday', () => {
  const format = roomTimeFormat('en-US', 'America/New_York')
  const deadline = Date.UTC(2026, 11, 31, 23)

  expect(roomPauseTime(deadline, Date.UTC(2026, 11, 31, 22), format)).toBe('6:00 PM')
  expect(roomPauseTime(deadline, Date.UTC(2026, 11, 24, 23), format)).toBe('Thu, Dec 31, 6:00 PM')
})
