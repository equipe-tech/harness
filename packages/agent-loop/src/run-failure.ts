import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option, Result } from 'effect'

import type { CodeModeCells } from './code-mode-cells.ts'
import { ProviderError } from './model-provider.ts'
import { stopCurrentRun, stopPausedRun } from './run-cancellation.ts'
import { CommandSessionClosureError } from './run-recovery.ts'
import { recordRunEnd } from './task-delegation.ts'
import type { Run, ThreadControl } from './thread-control.ts'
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

  const owned = yield* store.owned(threadId)

  yield* store.settle(threadId)

  while (true) {
    const history = yield* store.readForRun(threadId)

    if (!Option.contains(activeRun(history), runId)) {
      return true
    }

    const ended = yield* recordRunEnd(
      store,
      threadId,
      runId,
      history,
      recordedRunFailure(error),
      owned,
    )

    if (ended || !owned) {
      return true
    }
  }
})

const recoverFailedRun = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  control: ThreadControl,
  pausedRuns: Map<ThreadId, Run>,
  cells: CodeModeCells['Service'],
) => {
  const paused = pausedRuns.get(threadId)

  if (control.phase._tag !== 'Idle' || !paused) {
    return store.recover(threadId, stopCurrentRun(control))
  }

  pausedRuns.delete(threadId)

  return stopPausedRun(store, cells, threadId, paused)
}

const pauseEvent = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  error: ProviderError | ThreadStoreError,
): ThreadEventData | undefined => {
  const pendingEnd =
    error instanceof CommandSessionClosureError && replayDecision(history, runId) === 'End'

  const last = history.at(-1)

  if (pendingEnd && last?._tag === 'RunPaused' && last.pendingEnd === 'CommandSessionClosure') {
    return undefined
  }

  return {
    _tag: 'RunPaused',
    runId,
    ...recordedRunFailure(error),
    ...(pendingEnd && { pendingEnd: 'CommandSessionClosure' }),
  }
}

export const recordOpenRunPause = Effect.fnUntraced(
  function* (
    store: ThreadStore['Service'],
    threadId: ThreadId,
    error: ProviderError | ThreadStoreError,
    control: ThreadControl,
    pausedRuns: Map<ThreadId, Run>,
    cells: CodeModeCells['Service'],
  ) {
    const failed = yield* Effect.result(store.settle(threadId))

    if (failed._tag === 'Failure') {
      yield* recoverFailedRun(store, threadId, control, pausedRuns, cells)

      error = failed.failure
    }

    const owned = yield* store.owned(threadId)

    while (true) {
      const history = yield* store.readForRun(threadId)
      const run = activeRun(history)

      if (
        Option.isNone(run) ||
        (control.phase._tag !== 'Idle' && control.phase.run.id !== run.value)
      ) {
        pausedRuns.delete(threadId)

        return
      }

      const pause = pauseEvent(history, run.value, error)

      if (!pause) {
        return
      }

      if (!owned) {
        yield* store.appendBatch(threadId, [pause], undefined, run.value)

        return
      }

      if (yield* store.tryEnd(threadId, [pause])) {
        return
      }
    }
  },
  Effect.catchTag('ThreadStoreError', ({ operation }) =>
    Effect.logWarning(`Could not record the run pause: thread store ${operation} failed.`),
  ),
)

export const responseFailure = ({
  response,
  ended,
  interrupted,
}: {
  readonly response: Result.Result<void, ProviderError | ThreadStoreError>
  readonly ended: Option.Option<Extract<ThreadEventData, { _tag: 'ResponseEnded' }>>
  readonly interrupted: boolean
}) => {
  if (Result.isFailure(response)) {
    return response.failure
  }

  if (Option.isNone(ended) && !interrupted) {
    return new ProviderError({
      reason: 'MissingResponseEnd',
      message: 'The provider stream ended without a response end.',
    })
  }

  return undefined
}
