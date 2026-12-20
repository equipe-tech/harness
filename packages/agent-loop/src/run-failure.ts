import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { RunFailure } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { ProviderError } from './model-provider.ts'
import { recordRunEnd } from './task-delegation.ts'
import { activeRun } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

const recordedRunFailure = (error: ProviderError | ThreadStoreError): RunFailure =>
  error._tag === 'ProviderError'
    ? { reason: error.reason, message: error.recordedMessage ?? error.message }
    : {
        reason: 'ThreadStoreFailed',
        message: 'The agent loop could not read or write the thread history.',
      }

export const endOnFailure = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  error: ProviderError,
) {
  switch (error.reason) {
    case 'AccountChanged':
      yield* store.append(threadId, { _tag: 'ProviderAccountChanged', runId })

      break
    case 'BillingRestricted':
    case 'OutputLimitReached':
      break
    default:
      return false
  }

  const history = yield* store.readForRun(threadId)

  yield* recordRunEnd(store, threadId, runId, history, recordedRunFailure(error))

  return true
})

export const recordOpenRunPause = Effect.fnUntraced(
  function* (
    store: ThreadStore['Service'],
    threadId: ThreadId,
    error: ProviderError | ThreadStoreError,
  ) {
    const run = activeRun(yield* store.readForRun(threadId))

    if (Option.isNone(run)) {
      return
    }

    yield* store.append(threadId, {
      _tag: 'RunPaused',
      runId: run.value,
      ...recordedRunFailure(error),
    })
  },
  Effect.catchTag('ThreadStoreError', ({ operation }) =>
    Effect.logWarning(`Could not record the run pause: thread store ${operation} failed.`),
  ),
)
