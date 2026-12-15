import { expect, test } from 'bun:test'

import { Effect } from 'effect'
import type { Schema } from 'effect'
import { TestClock } from 'effect/testing'

import { planWindows, quotaEvents } from './claude-quota.ts'
import { decodeLine } from './cli-protocol.ts'

const live = (info: Schema.Json) =>
  decodeLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: info }), 0n).pipe(
    Effect.map((message) => (message.type === 'rate_limit_event' ? quotaEvents(message) : [])),
    Effect.provide(TestClock.layer()),
    Effect.runPromise,
  )

test('fills a missing live window without replacing a valid unified observation', async () => {
  const summary = { rateLimitType: 'five_hour', utilization: 0.31, resetsAt: 3600 }

  expect(await live({ ...summary, unifiedWindows: { five_hour: null } })).toEqual([
    {
      _tag: 'QuotaObserved',
      observation: {
        provider: 'Claude',
        window: 'five_hour',
        usedPercent: 31,
        resetsAt: 3_600_000,
        observedAt: 0,
      },
    },
  ])

  expect(
    await live({
      ...summary,
      unifiedWindows: { five_hour: { utilization: 0.68, resetsAt: 7200 } },
    }),
  ).toEqual([
    {
      _tag: 'QuotaObserved',
      observation: {
        provider: 'Claude',
        window: 'five_hour',
        usedPercent: 68,
        resetsAt: 7_200_000,
        observedAt: 0,
      },
    },
  ])

  expect(await live({ ...summary, resetsAt: '3600' })).toEqual([])

  expect(await live({ ...summary, utilization: 31 })).toEqual([])

  expect(
    await live({
      ...summary,
      unifiedWindows: { seven_day: { utilization: 0.59, resetsAt: 7200 } },
    }),
  ).toMatchObject([
    { observation: { window: 'seven_day', usedPercent: 59 } },
    { observation: { window: 'five_hour', usedPercent: 31 } },
  ])
})

test('isolates malformed limits and only publishes known plan windows once per family', () => {
  const reset = '2027-01-01T00:00:00.000000+00:00'
  const full = { utilization: 100, resets_at: reset }

  expect(
    planWindows(
      {
        five_hour: { ...full, utilization: 101 },
        seven_day: { ...full, resets_at: '2027' },
        seven_day_sonnet: { ...full, utilization: 0 },
        extra_usage: full,
        secret: full,
        model_scoped: [
          null,
          { ...full, display_name: 'Sonnet' },
          { ...full, display_name: 'Opus 5.5', utilization: 99.9 },
          { ...full, display_name: 'secret' },
          { ...full, display_name: 'Fable', utilization: -1 },
          { ...full, display_name: 'Haiku', resets_at: null },
        ],
      },
      123,
    ),
  ).toEqual([
    { window: 'seven_day_sonnet', usedPercent: 0, resetsAt: 1_798_761_600_000, observedAt: 123 },
    { window: 'seven_day_opus', usedPercent: 99, resetsAt: 1_798_761_600_000, observedAt: 123 },
  ])
})
