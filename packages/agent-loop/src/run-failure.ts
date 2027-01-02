import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { RunFailure } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import type { ProviderError } from './model-provider.ts'
import type { RequestedCompactions } from './requested-compaction.ts'
import { recordRunEnd } from './run-end.ts'
import { CommandSessionClosureError } from './run-recovery.ts'
import { activeRun, replayDecision } from './thread-projections.ts'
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
  compactions: Pick<RequestedCompactions, 'atRunEnd'>,
) {
  const accountChanged = error.reason === 'AccountChanged'

  if (
    !accountChanged &&
    error.reason !== 'BillingRestricted' &&
    error.reason !== 'OutputLimitReached'
  ) {
    return false
  }

  const history = yield* store.readForRun(threadId)

  yield* recordRunEnd(
    store,
    threadId,
    runId,
    history,
    recordedRunFailure(error),
    accountChanged ? [{ _tag: 'ProviderAccountChanged', runId }] : [],
    yield* compactions.atRunEnd(threadId, runId, history),
  )

  return true
})

export const recordOpenRunPause = Effect.fnUntraced(
  function* (
    store: ThreadStore['Service'],
    threadId: ThreadId,
    error: ProviderError | ThreadStoreError,
  ) {
    const history = yield* store.readForRun(threadId)
    const run = activeRun(history)

    if (Option.isNone(run)) {
      return
    }

    const pendingEnd =
      error instanceof CommandSessionClosureError && replayDecision(history, run.value) === 'End'

    const last = history.findLast((event) => event._tag !== 'ThreadNoticeQueued')

    if (pendingEnd && last?._tag === 'RunPaused' && last.pendingEnd === 'CommandSessionClosure') {
      return
    }

    yield* store.append(threadId, {
      _tag: 'RunPaused',
      runId: run.value,
      ...recordedRunFailure(error),
      ...(pendingEnd && { pendingEnd: 'CommandSessionClosure' }),
    })
  },
  Effect.catchTag('ThreadStoreError', ({ operation }) =>
    Effect.logWarning(`Could not record the run pause: thread store ${operation} failed.`),
  ),
)
