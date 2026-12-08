import { expect, test } from 'bun:test'

import { quotaResetLabel, quotaWindowLabel } from './quota-window.ts'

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

test('shows the clock time of a reset within a day and the weekday of a later one', () => {
  const now = Date.UTC(2026, 11, 7, 12)
  const hour = 60 * 60 * 1000

  expect(quotaResetLabel(now + 3 * hour, now)).toMatch(/^\d{2}:\d{2}$/u)
  expect(quotaResetLabel(now + 30 * hour, now)).not.toMatch(/\d/u)
})
