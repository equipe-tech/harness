import type { ThreadId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option, Result } from 'effect'

import { appendHistory } from './history-lineage.ts'
import { makeRunAdmission, privateUserInput } from './run-authority.ts'
import { recordRunCancellation } from './run-cancellation.ts'
import { recoverRun, runStartReader } from './run-recovery.ts'
import type { Run } from './run-response.ts'
import { pendingBoardWait, unreadBoardWake } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import { pendingInput } from './thread-projections.ts'
import type { PendingInput, RunAdmission } from './thread-projections.ts'
import { projectThreadRun } from './thread-status.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

type RunStart = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly takeover?: PendingInput
}

type BoardCall = NonNullable<ReturnType<typeof pendingBoardWait>>

const resumedBoard = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  { runId, toolCallId, sequence }: BoardCall,
  resume: NonNullable<ThreadCoordination['Service']['resumeBoard']>,
) {
  const result = yield* Effect.result(resume({ threadId, runId, toolCallId }))

  if (Result.isSuccess(result) && !result.success) {
    return
  }

  const events = yield* store.readForRun(threadId)

  if (projectThreadRun(events).runId !== runId) {
    return
  }

  const pending = pendingBoardWait(events)

  if (Result.isFailure(result)) {
    if (pending?.sequence === sequence) {
      yield* recordRunCancellation(store, threadId, runId, events)
    }

    return
  }

  if (!pending && unreadBoardWake(events, runId, toolCallId, sequence)) {
    return { events }
  }
})

export const makeRunStart = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  coordination: ThreadCoordination['Service'] | undefined,
  pausedRuns: ReadonlyMap<ThreadId, Run>,
) {
  const read = yield* runStartReader(store)
  const admit = makeRunAdmission(coordination?.canResumeInvitation)

  const acceptWake = Effect.fnUntraced(function* (
    threadId: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    runId: RunId,
  ) {
    if (
      !coordination?.confirmBoardWake ||
      !(yield* coordination.confirmBoardWake(threadId, runId))
    ) {
      return
    }

    return (yield* admit(threadId, events, runId)) ? { events } : undefined
  })

  const recoverWait = Effect.fnUntraced(function* (
    threadId: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    runId: RunId,
    wait: BoardCall | undefined,
  ): Effect.fn.Return<RunStart | undefined, ThreadStoreError> {
    const pending = pendingInput(events)
    const takeover = pending.find(privateUserInput)

    if (takeover) {
      const closed = yield* recordRunCancellation(store, threadId, runId, events)

      return Option.isSome(closed) ? { events: closed.value.events, takeover } : undefined
    }

    if (pending.length || !coordination?.resumeBoard) {
      return
    }

    const resumed = wait
      ? yield* resumedBoard(store, threadId, wait, coordination.resumeBoard)
      : { events }

    return resumed ? yield* acceptWake(threadId, resumed.events, runId) : undefined
  })

  const readStart = Effect.fnUntraced(function* (
    threadId: ThreadId,
    admission?: RunAdmission,
  ): Effect.fn.Return<RunStart | undefined, ThreadStoreError> {
    const events = yield* read(threadId)
    const { runId } = projectThreadRun(events)

    if (!runId) {
      return { events }
    }

    const wait = pendingBoardWait(events)

    if (wait?.runId === runId || unreadBoardWake(events, runId)) {
      return typeof admission === 'object'
        ? undefined
        : yield* recoverWait(threadId, events, runId, wait)
    }

    return (yield* admit(threadId, events, runId, admission)) ? { events } : undefined
  })

  return Effect.fnUntraced(function* (threadId: ThreadId, admission?: RunAdmission) {
    const start = yield* readStart(threadId, admission)

    if (!start) {
      return
    }

    const { events, takeover } = start
    const { runId, failure } = projectThreadRun(events)
    const paused = pausedRuns.get(threadId)
    const resumed = paused?.id === runId ? paused : undefined
    const recovered = resumed ? [] : yield* recoverRun(store, threadId, events)

    return { events: appendHistory(events, recovered), runId, failure, resumed, takeover }
  })
})
