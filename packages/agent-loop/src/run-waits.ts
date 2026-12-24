import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Option, Result } from 'effect'

import type { ModelProvider, ProviderError } from './model-provider.ts'
import type { Settled } from './run-response.ts'
import type { Streaming } from './thread-control.ts'
import type { ThreadStore } from './thread-store.ts'

const unsettledWait = {
  QuestionAsked: 'The response did not finish asking the question.',
  TaskDelegated: 'The response did not finish delegating the task.',
  WorkerMessaged: 'The response did not finish sending the message.',
} as const

export const releaseForWait = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  release: ModelProvider['Service']['releaseSession'],
  { request, pendingWorkers, stop }: Streaming,
  { ended, response, waits }: Settled,
) {
  if (
    Deferred.isDoneUnsafe(stop) ||
    Result.isFailure(response) ||
    Option.isNone(ended) ||
    (waits.length === 0 && (pendingWorkers.size === 0 || ended.value.decision === 'Continue'))
  ) {
    return
  }

  yield* store.settle(request.threadId)

  return yield* Effect.result(release?.(request) ?? Effect.void)
})

const finishUnparked = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: Streaming['request']['threadId'],
  waits: Settled['waits'],
  ended: Settled['ended'],
  stopped: boolean,
  failure: ProviderError | undefined,
) {
  if (waits.length > 0) {
    yield* store.appendBatch(threadId, [
      ...Option.toArray(ended),
      ...waits.map(({ _tag, runId, toolCallId }): ThreadEventData => ({
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        outcome: stopped
          ? { _tag: 'Cancelled' }
          : { _tag: 'Failed', message: failure?.message ?? unsettledWait[_tag] },
      })),
    ])
  }

  if (failure && !stopped) {
    return yield* failure
  }
})

export const settleWaits = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  { request, stop, run }: Streaming,
  { waits, ended }: Settled,
  released: Result.Result<void, ProviderError> | undefined,
  closeCells: Effect.Effect<void>,
) {
  const stopped = Deferred.isDoneUnsafe(stop)
  const { threadId, runId } = request

  if (!stopped && released && Result.isSuccess(released) && Option.isSome(ended)) {
    yield* closeCells

    if (waits.length === 0) {
      return (yield* run.authorize) ? 'Park' : 'Leave'
    }

    const saved = yield* store.appendBatch(threadId, [ended.value, ...waits], undefined, runId)

    if (saved.length) {
      return 'Park'
    }

    yield* finishUnparked(store, threadId, waits, ended, true, undefined)

    return 'Leave'
  }

  const failure = released && Result.isFailure(released) ? released.failure : undefined

  yield* finishUnparked(store, request.threadId, waits, ended, stopped, failure)

  return 'Continue'
})
