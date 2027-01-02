import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ScheduledMessage } from '@harness/contracts/scheduled-message'

import {
  draftedSchedule,
  newScheduleDraft,
  nextLabel,
  nextMessage,
  retypedMessage,
  scheduleLabel,
} from './schedule-draft.ts'

const now = Date.UTC(2026, 6, 1, 12, 10)
const draft = newScheduleDraft(now)

const label = (weekdays: ReadonlyArray<number>) =>
  scheduleLabel({ _tag: 'Daily', time: '09:00', weekdays }, 'Pacific/Apia')

const file = (start: number, end: number) => ({
  start,
  end,
  target: { _tag: 'File' as const, path: 'a.ts' },
})

test('a draft becomes a schedule only when its time is valid, ahead and at least one minute', () => {
  expect(draftedSchedule(draft, now)).toEqual({ _tag: 'Once', at: Date.UTC(2026, 6, 1, 13) })
  expect(draftedSchedule(draft, now + 3_600_000)).toBeUndefined()
  expect(draftedSchedule({ ...draft, at: '' }, now)).toBeUndefined()

  const interval = (minutes: string) =>
    draftedSchedule({ ...draft, mode: 'Interval', minutes }, now)

  expect(interval('90')).toEqual({ _tag: 'Interval', everyMs: 5_400_000 })
  expect(interval('0.5')).toBeUndefined()
  expect(interval('often')).toBeUndefined()
})

test('a daily label names its days and the time zone of a server elsewhere', () => {
  expect(label([5, 1, 4, 2, 3])).toBe('Weekdays at 09:00 (Pacific/Apia)')
  expect(label([])).toBe('Every day at 09:00 (Pacific/Apia)')
  expect(label([0, 6])).toBe('Sat, Sun at 09:00 (Pacific/Apia)')
})

test('a message that waits comes before the next one and says what it waits for', () => {
  const message: ScheduledMessage = {
    id: 'a',
    thread: ThreadId.make('thread'),
    text: 'Check',
    mentions: [],
    schedule: { _tag: 'Interval', everyMs: 60_000 },
    enabled: true,
    nextAt: 10,
    waiting: null,
    last: null,
  }

  const waiting: ScheduledMessage = {
    ...message,
    id: 'b',
    enabled: false,
    nextAt: null,
    waiting: { since: 5, on: 'UsageLimit' },
  }

  expect(nextMessage([message, waiting])?.id).toBe('b')
  expect(nextLabel(waiting)).toBe('Waiting for the usage limit')
  expect(nextMessage([{ ...message, enabled: false }])).toBeUndefined()
})

test('retyping keeps the mentions outside the changed text and drops one that was changed', () => {
  const before = { text: 'See @a.ts and @b.ts', mentions: [file(4, 9), file(14, 19)] }

  expect(retypedMessage(before, 'Please see @a.ts and @b.ts').mentions).toEqual([
    file(11, 16),
    file(21, 26),
  ])

  expect(retypedMessage(before, 'See @a.ts and @c.ts').mentions).toEqual([file(4, 9)])
})
