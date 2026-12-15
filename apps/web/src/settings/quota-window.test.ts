import { expect, test } from 'bun:test'

import {
  quotaLimitName,
  quotaPace,
  quotaPeriodLabel,
  quotaResetCountdown,
  quotaResetLabel,
  quotaResetTitle,
  quotaWindowLabel,
  resetFormat,
} from './quota-window.ts'
import { defaultUsage, usageCards } from './usage-preferences.ts'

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

  expect([300, 10_080, 1440, 'seven_day', 'seven_day_opus'].map(quotaPeriodLabel)).toEqual([
    '5h',
    'wk',
    '1d',
    'wk',
    'wk Opus',
  ])
})

test('shows the clock time of a reset later today and the weekday from tomorrow on', () => {
  const now = Date.UTC(2026, 11, 7, 12)
  const minute = 60 * 1000
  const day = 24 * 60 * minute
  const format = resetFormat('en-US', 'UTC')

  expect(
    [
      now + 3 * 60 * minute,
      now + 12 * 60 * minute - minute,
      now + 12 * 60 * minute,
      now + 2 * day,
    ].map((resetsAt) => quotaResetLabel(resetsAt, now, format)),
  ).toEqual(['15:00', '23:59', 'Tue', 'Wed'])

  expect(quotaResetTitle(now + day, format)).toMatch(/^Resets Dec 8, 2026(,| at) 12:00 PM$/u)
})

test('names limits for the usage limit band and counts down to each reset', () => {
  const now = Date.UTC(2026, 11, 7, 12)
  const minute = 60 * 1000
  const format = resetFormat('en-US', 'UTC')

  expect([300, 'five_hour', 10_080, 'seven_day_sonnet', 1440].map(quotaLimitName)).toEqual([
    '5-hour',
    '5-hour',
    'Weekly',
    'Weekly Sonnet',
    '1-day',
  ])

  expect(
    [now + 134 * minute, now + (2 * 24 + 17) * 60 * minute, now - minute].map((resetsAt) =>
      quotaResetCountdown(resetsAt, now, format),
    ),
  ).toEqual(['Resets 14:14 · in 2h 14m', 'Resets Thu 05:00 · in 2d 17h', 'Reset 11:59'])
})

test('omits the reset of a time outside the JavaScript date range', () => {
  expect(quotaResetLabel(9e15, 0)).toBe('')
  expect(quotaResetTitle(9e15)).toBeUndefined()
})

const hour = 3_600_000
const reading = { window: 300, resetsAt: 5 * hour, observedAt: 3 * hour, usedPercent: 80 }

test('allows five percentage points on either side of even spending before warning', () => {
  expect(
    [54, 55, 65, 66, 100].map(
      (usedPercent) =>
        quotaPace({ ...reading, window: 'five_hour', usedPercent }, 3 * hour)?.status,
    ),
  ).toEqual(['Under pace', 'On pace', 'On pace', 'Over pace', 'Limit reached'])
})

test('the marker advances with the clock but the limit forecast stays anchored to the sample', () => {
  expect(quotaPace(reading, 3 * hour)).toEqual({
    status: 'Over pace',
    expectedUsed: 60,
    limitAt: 13_500_000,
  })

  expect(quotaPace(reading, 3.5 * hour)).toEqual({
    status: 'Over pace',
    expectedUsed: 70,
    limitAt: 13_500_000,
  })

  expect(quotaPace(reading, 4 * hour)).toEqual({
    status: 'On pace',
    expectedUsed: 80,
    limitAt: null,
  })
})

test('remaining mode mirrors the weekly target without reversing the spending warning', () => {
  const weekly = {
    ...reading,
    window: 'seven_day_opus',
    resetsAt: 168 * hour,
    observedAt: 42 * hour,
  }

  const accounts = [
    { provider: 'Claude', id: 'studio', label: 'Studio', windows: [weekly] },
  ] as const

  const { cards } = usageCards(accounts, { ...defaultUsage, percentages: 'Remaining' }, 42 * hour)

  expect(cards[0]?.windows[0]?.pace).toEqual({
    status: 'Over pace',
    target: 75,
    limitAt: 189_000_000,
  })
})

test('omits an unknown clock and suppresses premature, future or elapsed forecasts', () => {
  expect(quotaPace({ ...reading, window: 'monthly_extra' }, 3 * hour)).toBeNull()
  expect(quotaPace(reading, null)).toBeNull()
  expect(quotaPace(reading, 5 * hour)).toBeNull()
  expect(quotaPace({ ...reading, observedAt: 60_000 }, 60_000)?.limitAt).toBeNull()
  expect(quotaPace(reading, 2 * hour)?.limitAt).toBeNull()
  expect(quotaPace({ ...reading, observedAt: hour }, 2 * hour)?.limitAt).toBeNull()
})
