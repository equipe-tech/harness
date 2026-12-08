import { expect, test } from 'bun:test'

import { quotaResetLabel, quotaResetTitle, quotaWindowLabel, resetFormat } from './quota-window.ts'

test('names Codex windows by their minutes and Claude windows by their keys', () => {
  expect([300, 10_080, 1440, 90, 45].map(quotaWindowLabel)).toEqual([
    '5h',
    '7d',
    '1d',
    '90m',
    '45m',
  ])

  expect(
    ['five_hour', 'seven_day', 'seven_day_opus', 'monthly_extra'].map(quotaWindowLabel),
  ).toEqual(['5h', '7d', '7d Opus', 'monthly extra'])
})

test('shows the clock time of a reset within a day and the weekday from a day on', () => {
  const now = Date.UTC(2026, 11, 7, 12)
  const minute = 60 * 1000
  const day = 24 * 60 * minute
  const format = resetFormat('en-US', 'UTC')

  expect(
    [now + 3 * 60 * minute, now + day - minute, now + day, now + 2 * day].map((resetsAt) =>
      quotaResetLabel(resetsAt, now, format),
    ),
  ).toEqual(['15:00', '11:59', 'Tue', 'Wed'])

  expect(quotaResetTitle(now + day, format)).toMatch(/^Resets Dec 8, 2026(,| at) 12:00 PM$/u)
})

test('omits the reset of a time outside the JavaScript date range', () => {
  expect(quotaResetLabel(9e15, 0)).toBe('')
  expect(quotaResetTitle(9e15)).toBeUndefined()
})
