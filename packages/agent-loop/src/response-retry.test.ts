import { expect, test } from 'bun:test'

import { Duration, Option } from 'effect'

import { planRetry } from './response-retry.ts'

const waits = (random: number) =>
  [0, 1, 2].map((retries) =>
    planRetry({ failure: { reason: 'StreamFailed' }, retries, random }).pipe(
      Option.map(({ attempt, wait }) => [attempt, Duration.toMillis(wait)]),
      Option.getOrUndefined,
    ),
  )

test('waits between half of each step and the whole step', () => {
  expect(waits(0)).toEqual([
    [1, 1000],
    [2, 4000],
    [3, 15_000],
  ])

  expect(waits(1)).toEqual([
    [1, 2000],
    [2, 8000],
    [3, 30_000],
  ])
})

test('plans no retry after the third retry', () => {
  expect(planRetry({ failure: { reason: 'StreamFailed' }, retries: 3, random: 0 })).toEqual(
    Option.none(),
  )
})

test.each([
  'UsageLimitReached',
  'ProviderUnavailable',
  'InvalidResponse',
  'ContextOverflow',
] as const)('plans no retry for %s', (reason) => {
  expect(planRetry({ failure: { reason }, retries: 0, random: 0 })).toEqual(Option.none())
})

test('waits the time that the provider requested instead of the step', () => {
  const retry = planRetry({
    failure: { reason: 'RateLimited', retryAfter: Duration.seconds(60) },
    retries: 0,
    random: 0,
  })

  expect(retry).toEqual(
    Option.some({ attempt: 1, reason: 'RateLimited', wait: Duration.seconds(60) }),
  )
})

test('plans no retry when the provider requests more than 60 seconds', () => {
  const retry = planRetry({
    failure: { reason: 'RateLimited', retryAfter: Duration.millis(60_001) },
    retries: 0,
    random: 0,
  })

  expect(retry).toEqual(Option.none())
})
