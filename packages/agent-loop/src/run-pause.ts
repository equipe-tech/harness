import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Option } from 'effect'

import type { ProviderError } from './model-provider.ts'
import { activeRun } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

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
      reason: error._tag === 'ProviderError' ? error.reason : 'ThreadStoreFailed',
      message:
        error._tag === 'ProviderError'
          ? (error.recordedMessage ?? error.message)
          : 'The agent loop could not read or write the thread history.',
    })
  },
  Effect.catchTag('ThreadStoreError', ({ operation }) =>
    Effect.logWarning(`Could not record the run pause: thread store ${operation} failed.`),
  ),
)
