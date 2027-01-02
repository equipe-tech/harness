import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { boardContinuation, pauseBoardWake } from './board-continuation.ts'
import type { ProviderError } from './model-provider.ts'
import { recordRunEnd } from './run-end.ts'
import { CommandSessionClosureError } from './run-recovery.ts'
import { activeRun, isInvitationInput, queuedInputs, replayDecision } from './thread-projections.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

const teamPause = (error: ProviderError | ThreadStoreError) =>
  error._tag === 'ProviderError' && error.teamLimit ? { teamLimit: error.teamLimit } : {}

const recordedRunFailure = (error: ProviderError | ThreadStoreError): RunFailure =>
  error._tag === 'ProviderError'
    ? { reason: error.reason, message: error.recordedMessage ?? error.message }
    : {
        reason: 'ThreadStoreFailed',
        message: 'The agent loop could not read or write the thread history.',
      }

const accountChange = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ReadonlyArray<ThreadEventData> => [
  { _tag: 'ProviderAccountChanged', runId },
  ...queuedInputs(history)
    .filter(isInvitationInput)
    .map(({ inputId }) => ({ _tag: 'InputWithdrawn', inputId }) as const),
]

export const endOnFailure = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  error: ProviderError,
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
    accountChanged ? accountChange(history, runId) : [],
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

    const last = history.findLast(
      (event) => event._tag !== 'ThreadNoticeQueued' && event._tag !== 'BoardReportDelivered',
    )

    if (pendingEnd && last?._tag === 'RunPaused' && last.pendingEnd === 'CommandSessionClosure') {
      return
    }

    const note = error._tag === 'ThreadStoreError' && boardContinuation(history, run.value)

    const pause: ThreadEventData = {
      _tag: 'RunPaused',
      runId: run.value,
      ...recordedRunFailure(error),
      ...teamPause(error),
      ...(pendingEnd && { pendingEnd: 'CommandSessionClosure' }),
    }

    if (note) {
      yield* pauseBoardWake(store, threadId, history, pause, note.inputId)
    } else {
      yield* store.append(threadId, pause)
    }
  },
  Effect.catchTag('ThreadStoreError', ({ operation }) =>
    Effect.logWarning(`Could not record the run pause: thread store ${operation} failed.`),
  ),
)
