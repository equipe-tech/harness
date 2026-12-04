import { RetriedFailure } from '@harness/contracts/thread-event'
import { Clock, Duration, Effect, Option, Random, Schema } from 'effect'

import type { ProviderError } from './model-provider.ts'
import type { Streaming } from './run-response.ts'
import type { ThreadStore } from './thread-store.ts'

const steps = [Duration.seconds(2), Duration.seconds(8), Duration.seconds(30)]

const longestRequestedWait = Duration.seconds(60)

const isRetried = Schema.is(RetriedFailure)

export type PlannedRetry = {
  readonly attempt: number
  readonly reason: RetriedFailure
  readonly wait: Duration.Duration
}

export const planRetry = ({
  failure: { reason, retryAfter },
  retries,
  random,
}: {
  readonly failure: Pick<ProviderError, 'reason' | 'retryAfter'>
  readonly retries: number
  readonly random: number
}): Option.Option<PlannedRetry> => {
  const step = steps[retries]

  if (step === undefined || !isRetried(reason)) {
    return Option.none()
  }

  const attempt = retries + 1

  if (retryAfter === undefined) {
    const wait = Duration.millis(Math.ceil(Duration.toMillis(step) * (0.5 + random / 2)))

    return Option.some({ attempt, reason, wait })
  }

  return Duration.isGreaterThan(retryAfter, longestRequestedWait)
    ? Option.none()
    : Option.some({ attempt, reason, wait: retryAfter })
}

export const retriesAfter = (ended: Option.Option<unknown>, retries: number) =>
  Option.isSome(ended) ? 0 : retries

export const scheduleRetry = Effect.fnUntraced(function* (
  store: typeof ThreadStore.Service,
  { run, request, retries }: Streaming,
  failure: ProviderError,
  carriesInput: boolean,
) {
  const planned = planRetry({ failure, retries, random: yield* Random.next })

  if (Option.isNone(planned)) {
    return Option.none()
  }

  const { attempt, reason } = planned.value
  const wait = carriesInput ? Duration.zero : planned.value.wait
  const retryAt = (yield* Clock.currentTimeMillis) + Math.ceil(Duration.toMillis(wait))

  const scheduled = yield* store.append(request.threadId, {
    _tag: 'ResponseRetryScheduled',
    runId: run.id,
    responseId: request.responseId,
    reason,
    attempt,
    retryAt,
  })

  return Option.some({ scheduled, start: { retries: attempt, startAt: retryAt } })
})
