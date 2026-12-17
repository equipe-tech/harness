import type { RunId } from '@harness/contracts/ids'
import { RetriedFailure } from '@harness/contracts/thread-event'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Duration, Effect, Option, Random, Schema } from 'effect'

import type { ProviderError } from './model-provider.ts'
import type { Streaming } from './run-response.ts'
import { projectThreadRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'

const steps = [Duration.seconds(2), Duration.seconds(8), Duration.seconds(30)]

const longestRequestedWait = Duration.seconds(60)

export const longestRetryWait = Duration.toMillis(longestRequestedWait)

const isRetried = Schema.is(RetriedFailure)

type PlannedRetry = {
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

type ScheduledRetry = Extract<ThreadEvent, { _tag: 'ResponseRetryScheduled' }>

const budgetResets = ['ResponseEnded', 'RunPaused'] as const

const waitEnds = [
  ...budgetResets,
  'ResponseStarted',
  'ResponseFailed',
  'ResponseInterrupted',
  'InputAccepted',
] as const

export const retryBoundaries = [
  'ResponseRetryScheduled',
  ...waitEnds,
  'RunCancelled',
  'RunEnded',
] as const

const resetsBudget = new Set<ThreadEvent['_tag']>(budgetResets)

const endsWait = new Set<ThreadEvent['_tag']>(waitEnds)

const retryBudget = (history: ReadonlyArray<ThreadEvent>, runId: RunId) => {
  let retries = 0
  let pending: ScheduledRetry | undefined

  for (const event of history) {
    if (!('runId' in event) || event.runId !== runId) {
      continue
    }

    if (event._tag === 'ResponseRetryScheduled') {
      retries = event.attempt

      pending = event
    } else if (endsWait.has(event._tag)) {
      retries = resetsBudget.has(event._tag) ? 0 : retries

      pending = undefined
    }
  }

  return { retries, pending }
}

export const retryStart = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  carriesInput: boolean,
) => {
  const { retries, pending } = retryBudget(history, runId)

  return { retries, startAt: carriesInput || pending === undefined ? 0 : pending.retryAt }
}

export const pendingRetry = (history: ReadonlyArray<ThreadEvent>) => {
  const { runId } = projectThreadRun(history)

  return runId === undefined ? undefined : retryBudget(history, runId).pending
}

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
