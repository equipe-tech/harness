import type { InputId, ThreadId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option, Result } from 'effect'

import { boardDispatchReceipt } from './board-continuation.ts'
import { appendHistory } from './history-lineage.ts'
import {
  answersMessage,
  boardContinuation,
  invitationRun,
  makeRunAdmission,
  planningOrigin,
  queuedMessages,
} from './run-authority.ts'
import { recordRunCancellation } from './run-cancellation.ts'
import { recoverRun, runStartReader } from './run-recovery.ts'
import type { Run } from './run-response.ts'
import { pendingBoardWait, unreadBoardWake } from './thread-coordination.ts'
import type { BoardWake, ThreadCoordination } from './thread-coordination.ts'
import { pendingInput } from './thread-projections.ts'
import type { PendingInput, RunAdmission } from './thread-projections.ts'
import { projectThreadRun } from './thread-status.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'

type RunStart = {
  readonly events: ReadonlyArray<ThreadEvent>
  readonly joined?: ReadonlyArray<PendingInput>
  readonly dispatchWake?: BoardDispatch
}

type ConfirmWake = NonNullable<ThreadCoordination['Service']['confirmBoardWake']>

export type BoardDispatch = {
  readonly check: (retry?: number) => ReturnType<ConfirmWake>
  readonly retire: Effect.Effect<RunStart | undefined, ThreadStoreError>
}

type BoardCall = NonNullable<ReturnType<typeof pendingBoardWait>>

const interruptedWait = JSON.stringify({
  interrupted: 'The user sent a message, so this wait ended without a signal.',
})

const releaseWake = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
) {
  const events = yield* store.readForRun(threadId)

  if (projectThreadRun(events).runId === runId) {
    const joined = queuedMessages(events)

    if (joined.length || answersMessage(events, runId)) {
      return { events, joined }
    }

    yield* recordRunCancellation(store, threadId, runId, events, { cause: 'BoardWait' })
  }
})

const joinMessages = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  joined: ReadonlyArray<PendingInput>,
  wait: BoardCall | undefined,
) {
  if (!wait) {
    return { events, joined }
  }

  const { runId, toolCallId } = wait

  yield* store.append(threadId, {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    outcome: { _tag: 'Completed', content: interruptedWait },
  })

  return { events: yield* store.readForRun(threadId), joined }
})

const wakeIdentity = (
  events: ReadonlyArray<ThreadEvent>,
  threadId: ThreadId,
  runId: RunId,
): BoardWake | undefined => {
  const wake = boardDispatchReceipt(events, runId)
  const origin = planningOrigin(events, threadId, runId)

  if (!wake || !origin || typeof wake.result !== 'string') {
    return
  }

  const {
    call: { toolCallId, sequence },
    result,
    accepted,
    paused,
    checkpoint,
  } = wake

  const invitation = origin.kind === 'Invitation' ? invitationRun(events, runId) : undefined

  return {
    toolCallId,
    sequence,
    result,
    ...(invitation && { invitation }),
    ...(accepted && { accepted }),
    ...(paused && { paused }),
    ...(checkpoint && { checkpoint }),
  }
}

export const admitBoardWake = (
  coordination: ThreadCoordination['Service'] | undefined,
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
) => {
  const confirm = coordination?.confirmBoardWake
  const identity = wakeIdentity(events, threadId, runId)

  return confirm && identity
    ? Effect.scoped(confirm(threadId, runId, identity))
    : Effect.succeed(false)
}

const admittedReceipt = ({ accepted, checkpoint, paused }: BoardWake) =>
  accepted ?? checkpoint ?? paused

const pausedWithoutInput = (
  events: ReadonlyArray<ThreadEvent>,
  receipt: ReturnType<typeof boardDispatchReceipt>,
) => receipt?.paused && !receipt.accepted && !pendingInput(events).length

const dispatchBoard = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  coordination: ThreadCoordination['Service'] | undefined,
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  continuation?: InputId,
): Effect.fn.Return<RunStart | undefined, ThreadStoreError> {
  const confirm = coordination?.confirmBoardWake
  const identity = wakeIdentity(events, threadId, runId)
  const retire = releaseWake(store, threadId, runId)

  if (!confirm || !identity) {
    return yield* retire
  }

  if (!admittedReceipt(identity)) {
    const allowed = yield* Effect.scoped(confirm(threadId, runId, identity)).pipe(Effect.result)

    if (Result.isFailure(allowed)) {
      return
    }

    if (!allowed.success) {
      if (continuation) {
        yield* retire
      }

      return
    }
  }

  const wake = continuation ? { ...identity, accepted: continuation } : identity

  return {
    events,
    dispatchWake: {
      check: (retry) =>
        confirm(
          threadId,
          runId,
          retry
            ? { ...wake, checkpoint: { _tag: 'ResponseRetryScheduled', sequence: retry } }
            : wake,
          true,
        ),
      retire,
    },
  }
})

const resumedBoard = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  { runId, toolCallId, sequence }: BoardCall,
  coordination: ThreadCoordination['Service'] | undefined,
) {
  if (!coordination?.resumeBoard) {
    return
  }

  const result = yield* Effect.result(coordination.resumeBoard({ threadId, runId, toolCallId }))

  if (Result.getSuccess(result).pipe(Option.contains(false))) {
    return
  }

  const events = yield* store.readForRun(threadId)

  if (projectThreadRun(events).runId !== runId) {
    return
  }

  const pending = pendingBoardWait(events)

  if (Result.isFailure(result)) {
    if (pending?.sequence === sequence) {
      yield* recordRunCancellation(store, threadId, runId, events, { cause: 'BoardWait' })
    }

    return
  }

  if (!pending && unreadBoardWake(events, runId, toolCallId, sequence)) {
    return yield* dispatchBoard(store, coordination, threadId, events, runId)
  }
})

export const makeRunStart = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  coordination: ThreadCoordination['Service'] | undefined,
  pausedRuns: ReadonlyMap<ThreadId, Run>,
) {
  const read = yield* runStartReader(store)
  const admit = makeRunAdmission(coordination?.canResumeInvitation)

  const recoverWait = Effect.fnUntraced(function* (
    threadId: ThreadId,
    events: ReadonlyArray<ThreadEvent>,
    runId: RunId,
    wait: BoardCall | undefined,
  ): Effect.fn.Return<RunStart | undefined, ThreadStoreError> {
    const pending = pendingInput(events)
    const joined = queuedMessages(events)

    if (joined.length) {
      return yield* joinMessages(store, threadId, events, joined, wait)
    }

    const continuation = boardContinuation(events, runId)

    if (pending.length && !continuation) {
      return
    }

    if (wait) {
      return yield* resumedBoard(store, threadId, wait, coordination)
    }

    return yield* dispatchBoard(store, coordination, threadId, events, runId, continuation?.inputId)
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

    const receipt = boardDispatchReceipt(events, runId)

    if (pausedWithoutInput(events, receipt)) {
      return
    }

    if (wait?.runId === runId || receipt) {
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

    const { events, joined, dispatchWake } = start
    const { runId, failure } = projectThreadRun(events)
    const paused = pausedRuns.get(threadId)
    const resumed = paused?.id === runId ? paused : undefined
    const recovered = resumed ? [] : yield* recoverRun(store, threadId, events)

    return {
      events: appendHistory(events, recovered),
      runId,
      failure,
      resumed,
      joined,
      dispatchWake,
    }
  })
})
