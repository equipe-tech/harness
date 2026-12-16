import { expect, test } from 'bun:test'

import { ResponseId, RunId } from '@harness/contracts/ids'
import { Duration, Option } from 'effect'

import { acceptedRun } from './agent-loop.fixture.ts'
import { planRetry, retryStart } from './response-retry.ts'

const runId = RunId.make('retrying')
const responseId = ResponseId.make('failed')

const scheduled = (attempt: number, retryAt: number) =>
  ({
    _tag: 'ResponseRetryScheduled',
    runId,
    responseId,
    reason: 'StreamFailed',
    attempt,
    retryAt,
  }) as const

const started = (attempt: number) =>
  ({
    _tag: 'ResponseStarted',
    runId,
    responseId,
    model: 'stub',
    thinking: 'low',
    speed: 'fast',
    attempt,
  }) as const

const failed = { _tag: 'ResponseFailed', runId, responseId, reason: 'StreamFailed' } as const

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

test('resumes a saved retry with its count and planned time unless input ends the wait', () => {
  const saved = acceptedRun(
    runId,
    started(1),
    failed,
    scheduled(1, 1000),
    started(2),
    failed,
    scheduled(2, 9000),
  )

  expect(retryStart(saved, runId, false)).toEqual({ retries: 2, startAt: 9000 })
  expect(retryStart(saved, runId, true)).toEqual({ retries: 2, startAt: 0 })
})

test('keeps the count of a retry that started before the restart but not its wait', () => {
  expect(retryStart(acceptedRun(runId, scheduled(2, 9000), started(3)), runId, false)).toEqual({
    retries: 2,
    startAt: 0,
  })
})

test('starts a new count after the run pauses', () => {
  const paused = acceptedRun(runId, scheduled(3, 9000), started(4), failed, {
    _tag: 'RunPaused',
    runId,
    reason: 'StreamFailed',
    message: 'Failed.',
  })

  expect(retryStart(paused, runId, false)).toEqual({ retries: 0, startAt: 0 })
})
