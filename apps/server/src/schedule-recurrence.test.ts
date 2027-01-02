import { expect, test } from 'bun:test'

import type { MessageSchedule } from '@harness/contracts/scheduled-message'
import { DateTime } from 'effect'

import {
  makeSlotCorrections,
  nextSlot,
  rezonedSlot,
  sameSchedule,
  sendableSlot,
} from './schedule-recurrence.ts'

const at = (time: string) => Date.parse(time)
const zone = (name: string) => DateTime.zoneMakeNamedUnsafe(name)
const utc = zone('UTC')

const daily = (time: string, ...weekdays: ReadonlyArray<number>): MessageSchedule => ({
  _tag: 'Daily',
  time,
  weekdays,
})

const every = (everyMs: number): MessageSchedule => ({ _tag: 'Interval', everyMs })

test.each([
  ['later today', daily('09:00'), 'UTC', '2026-07-01T08:59:00Z', '2026-07-01T09:00:00Z'],
  [
    'the exact minute is used',
    daily('09:00'),
    'UTC',
    '2026-07-01T09:00:00Z',
    '2026-07-02T09:00:00Z',
  ],
  [
    'weekdays only',
    daily('09:00', 1, 2, 3, 4, 5),
    'UTC',
    '2026-07-03T10:00:00Z',
    '2026-07-06T09:00:00Z',
  ],
  [
    'an hour the spring change skips',
    daily('02:30'),
    'America/New_York',
    '2026-03-08T05:00:00Z',
    '2026-03-08T07:30:00Z',
  ],
  [
    'a weekday whose date starts in a gap',
    daily('09:00', 6),
    'America/Nuuk',
    '2026-03-28T01:30:00Z',
    '2026-03-28T11:00:00Z',
  ],
  [
    'the first repeated autumn hour',
    daily('01:30'),
    'America/New_York',
    '2026-11-01T05:00:00Z',
    '2026-11-01T05:30:00Z',
  ],
  [
    'not the second repeated autumn hour',
    daily('01:30'),
    'America/New_York',
    '2026-11-01T05:31:00Z',
    '2026-11-02T06:30:00Z',
  ],
] as const)('a daily message sends at local time: %s', (_, schedule, name, from, next) => {
  expect(nextSlot(schedule, at(from), zone(name))).toBe(at(next))
})

test('an interval keeps its cadence after a late check and skips the slots that passed', () => {
  const due = at('2026-07-01T09:00:00Z')

  expect(nextSlot(every(60_000), due + 3000, utc, due)).toBe(due + 60_000)
  expect(nextSlot(every(60_000), due + 185_000, utc, due)).toBe(due + 240_000)
})

test('a daily slot is sendable for ten minutes and a later slot replaces a missed one', () => {
  const due = at('2026-07-01T09:00:00Z')
  const sendable = (now: string) => sendableSlot(daily('09:00'), due, at(now), utc)

  expect(sendable('2026-07-01T09:10:00Z')).toBe(due)
  expect(sendable('2026-07-01T09:10:01Z')).toBeNull()
  expect(sendable('2026-07-03T09:05:00Z')).toBe(at('2026-07-03T09:00:00Z'))
})

test('a slot saved in another time zone moves to the same local time', () => {
  const slot = at('2026-07-02T09:00:00Z')
  const now = at('2026-07-01T12:00:00Z')

  expect(rezonedSlot(daily('09:00'), slot, now, zone('America/New_York'))).toBe(
    at('2026-07-02T13:00:00Z'),
  )

  expect(rezonedSlot(daily('09:00'), slot, now, utc)).toBeNull()
})

test('the same days in another order are the same schedule', () => {
  expect(sameSchedule(daily('09:00', 1, 2), daily('09:00', 2, 1))).toBe(true)
  expect(sameSchedule(daily('09:00'), daily('09:00', 0, 1, 2, 3, 4, 5, 6))).toBe(true)
  expect(sameSchedule(daily('09:00'), daily('09:01'))).toBe(false)
})

test('a slot saved by a clock that was ahead moves back, and returns if the clock does', () => {
  const ahead = at('2026-07-02T10:00:00Z')
  const behind = at('2026-07-01T10:00:00Z')
  const schedule = every(300_000)
  const saved = { id: 'a', schedule, slot: ahead + 300_000, savedAt: ahead, lastAt: ahead }
  const corrections = makeSlotCorrections()

  corrections.observe(ahead)

  expect(corrections.observe(behind)).toBe(true)

  const moved = corrections.correct(saved, behind, utc)

  expect(moved).toBe(behind + 300_000)
  expect(corrections.observe(ahead + 1000)).toBe(true)

  expect(
    corrections.correct({ ...saved, slot: behind + 300_000, savedAt: behind }, ahead + 1000, utc),
  ).toBe(saved.slot)
})
