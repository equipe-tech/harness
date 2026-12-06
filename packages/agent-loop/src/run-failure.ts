import type { ThreadId } from '@harness/contracts/ids'
import type { RunFailure } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { ProviderError } from './model-provider.ts'
import { activeRun } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

export const recordedRunFailure = (error: ProviderError | ThreadStoreError): RunFailure =>
  error._tag === 'ProviderError'
    ? { reason: error.reason, message: error.recordedMessage ?? error.message }
    : {
        reason: 'ThreadStoreFailed',
        message: 'The agent loop could not read or write the thread history.',
      }

export const recordOpenRunPause = Effect.fnUntraced(
  function* (
    store: ThreadStore['Service'],
    threadId: ThreadId,
    error: ProviderError | ThreadStoreError,
  ) {
    const run = activeRun(yield* store.read(threadId))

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
