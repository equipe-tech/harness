import { RunId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Option, Ref } from 'effect'

import { queuedBoardNote } from './board-continuation.ts'
import type { CodeModeCells } from './code-mode-cells.ts'
import { invitationOwnsRun, queuedInvitationReports } from './invitation-reports.ts'
import { recoverRun } from './run-recovery.ts'
import type { Run } from './run-response.ts'
import { closeOpenTasks } from './task-delegation.ts'
import type { ThreadControl } from './thread-control.ts'
import { pendingBoardWait } from './thread-coordination.ts'
import {
  activeRun,
  isQueuedInput,
  recoverCells,
  recoveryEvents,
  submittedInput,
} from './thread-projections.ts'
import { followRequest } from './thread-requests.ts'
import { projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import type { ThreadStoreError } from './thread-store.ts'
import { cancelThreadWaits } from './thread-waits.ts'

export { invitationOwnsRun, queuedInvitationReports } from './invitation-reports.ts'

export type CancelledRun = {
  readonly runId: RunId
  readonly events: ReadonlyArray<ThreadEvent>
}

class OwnedCancellation extends Context.Service<
  OwnedCancellation,
  Ref.Ref<Option.Option<CancelledRun>>
>()('@harness/agent-loop/OwnedCancellation') {}

export const ownedCancellation = <E>(cancel: Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    const receipt = yield* Ref.make(Option.none<CancelledRun>())

    yield* Effect.provideService(cancel, OwnedCancellation, receipt)

    return yield* Ref.get(receipt)
  })

const cancellationGuard = (source: ThreadId | undefined, target: ThreadId) =>
  source === undefined ? undefined : { coordination: { source, target } }

type CancellationOrigin = Pick<
  Extract<ThreadEventData, { _tag: 'RunCancelled' }>,
  'source' | 'cause'
>

const commitCancellation = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
  before: ReadonlyArray<ThreadEventData>,
  { source, cause }: CancellationOrigin = {},
) =>
  Effect.gen(function* () {
    const saved = yield* store.appendBatch(
      threadId,
      [
        ...before,
        { _tag: 'RunCancelled', runId, ...(source && { source }), ...(cause && { cause }) },
      ],
      undefined,
      cancellationGuard(source, threadId),
    )

    if (!saved.length) {
      return Option.none<CancelledRun>()
    }

    const result = { runId, events: [...events, ...saved] }
    const receipt = yield* Effect.serviceOption(OwnedCancellation)

    if (Option.isSome(receipt)) {
      yield* Ref.set(receipt.value, Option.some(result))
    }

    return Option.some(result)
  })

export const recordRunCancellation = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
  origin: CancellationOrigin = {},
  recovery: ReadonlyArray<ThreadEventData> = [],
) => {
  const pending = projectPendingQuestion(events) ?? pendingBoardWait(events)

  const waits = [...recovery, ...closeOpenTasks(events, runId), ...cancelThreadWaits(events, runId)]
  const continuation = queuedBoardNote(events, runId)

  if (continuation) {
    waits.push({ _tag: 'InputWithdrawn', inputId: continuation.inputId })
  }

  if (pending?.runId === runId) {
    waits.push({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: pending.toolCallId,
      outcome: { _tag: 'Cancelled' },
    })
  }

  return commitCancellation(store, threadId, runId, events, waits, origin)
}

export const cancelledRun = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) =>
  runId !== undefined &&
  projectThreadRun(events).lastRunId === runId &&
  events.some((event) => event._tag === 'RunCancelled' && event.runId === runId && !event.afterEnd)
    ? Option.some({ runId, events })
    : Option.none<CancelledRun>()

const cancelFromHistory = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
  origin?: CancellationOrigin,
) =>
  Effect.gen(function* () {
    if (Option.getOrUndefined(activeRun(events)) !== runId) {
      return cancelledRun(events, runId)
    }

    const recovered = yield* recoverRun(store, threadId, events)

    return yield* recordRunCancellation(store, threadId, runId, [...events, ...recovered], origin)
  })

export type PausedRun = {
  readonly runId: RunId
  readonly paused: (events: ReadonlyArray<ThreadEvent>) => boolean
  readonly cause?: CancellationOrigin['cause']
}

export type RunTarget = RunId | PausedRun

const pausedOrigin = ({ cause }: PausedRun): CancellationOrigin => (cause ? { cause } : {})

export const cancelSavedRun = (threadId: ThreadId, target: RunTarget) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const events = yield* store.read(threadId)

    if (typeof target === 'string') {
      return yield* cancelFromHistory(store, threadId, target, events)
    }

    return target.paused(events)
      ? yield* cancelFromHistory(store, threadId, target.runId, events, pausedOrigin(target))
      : Option.none<CancelledRun>()
  })

export const inputRun = (events: ReadonlyArray<ThreadEvent>, inputId: InputId) =>
  Option.fromUndefinedOr(
    events.find(
      (event): event is Extract<ThreadEvent, { _tag: 'InputAccepted' | 'QuestionAnswered' }> =>
        (event._tag === 'InputAccepted' || event._tag === 'QuestionAnswered') &&
        event.inputId === inputId,
    )?.runId,
  )

export const withdrawInput = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  inputId: InputId,
) =>
  Effect.gen(function* () {
    if (isQueuedInput(yield* store.read(threadId), inputId)) {
      yield* store.append(threadId, { _tag: 'InputWithdrawn', inputId })
    }
  })

export const withdrawSavedInput = (threadId: ThreadId, inputId: InputId) =>
  Effect.flatMap(ThreadStore, (store) => withdrawInput(store, threadId, inputId))

const stopsRequest = (event: ThreadEvent, runId: RunId) =>
  (event._tag === 'QuestionAnswered' ||
    event._tag === 'RunPaused' ||
    event._tag === 'RunEnded' ||
    event._tag === 'RunCancelled') &&
  event.runId === runId

const joinedOutcome = (
  events: ReadonlyArray<ThreadEvent>,
  { inputId, runId }: Extract<ThreadEvent, { _tag: 'InputAccepted' }>,
  joined: RunId,
) => {
  const input = runId === joined ? submittedInput(events, inputId) : undefined

  return input?._tag === 'InputQueued' && input.origin?.kind === 'Outcome'
}

export const exclusiveAgentRun = (
  events: ReadonlyArray<ThreadEvent>,
  inputId: InputId,
  runId: RunId,
) => {
  const first = events.find((event) => event._tag === 'InputAccepted' && event.inputId === inputId)

  if (first?._tag !== 'InputAccepted' || first.runId !== runId) {
    return false
  }

  return !events.some(
    (event) =>
      (event._tag === 'InputAccepted' &&
        event !== first &&
        (event.runId === runId || event.sequence > first.sequence) &&
        !joinedOutcome(events, event, runId)) ||
      stopsRequest(event, runId) ||
      (event._tag === 'InputQueued' && !event.origin && event.sequence > first.sequence),
  )
}

const exclusiveRequestRun = (events: ReadonlyArray<ThreadEvent>, request: InputId) => {
  const state = followRequest(request, events)
  const input = submittedInput(events, request)
  const origin = input?._tag === 'InputQueued' ? input.origin : undefined

  return state._tag === 'Running' &&
    !state.shared &&
    state.runId === projectThreadRun(events).runId &&
    (!origin?.invitation || invitationOwnsRun(events, state.runId, origin)) &&
    exclusiveAgentRun(events, state.inputId, state.runId)
    ? state.runId
    : undefined
}

export type AgentRequester = {
  readonly source: ThreadId
  readonly queuedOnly?: boolean
  readonly outcomeOf?: InputId
  readonly stoppedRun?: RunId
}

export type AgentCancellation = {
  readonly inputId: InputId
  readonly requester: AgentRequester | undefined
}

type NoRun = 'unchanged' | 'withdrawn' | 'denied'

export type AgentCancellationResult = NoRun | { readonly runId: RunId }

type Target = { readonly runId: RunId | undefined; readonly origin?: CancellationOrigin }

const matchesRequest = (
  events: ReadonlyArray<ThreadEvent>,
  { inputId, requester }: AgentCancellation,
) => {
  const input = submittedInput(events, inputId)
  const outcomeOf = requester?.outcomeOf

  return (
    input?._tag === 'InputQueued' &&
    input.origin?.kind === (outcomeOf ? 'Outcome' : 'Request') &&
    input.origin.request === (outcomeOf ?? inputId) &&
    (!requester || input.origin.thread === requester.source)
  )
}

const pendingRequests = (
  events: ReadonlyArray<ThreadEvent>,
  { inputId, requester }: AgentCancellation,
) => {
  if (isQueuedInput(events, inputId)) {
    return [inputId]
  }

  const parent = submittedInput(events, inputId)

  if (
    (requester && !requester.queuedOnly) ||
    parent?._tag !== 'InputQueued' ||
    !parent.origin?.invitation
  ) {
    return []
  }

  return queuedInvitationReports(events, parent.origin.thread, parent.origin).map(
    (input) => input.inputId,
  )
}

const agentCancellationTarget = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  agent: AgentCancellation,
  events: ReadonlyArray<ThreadEvent>,
): Effect.fn.Return<NoRun | Target, ThreadStoreError> {
  const { inputId, requester } = agent
  const source = requester?.source
  const queuedOnly = requester?.queuedOnly

  if (!matchesRequest(events, agent)) {
    return 'unchanged'
  }

  const queued = pendingRequests(events, agent)

  if (queued.length) {
    const saved = yield* store.appendBatch(
      threadId,
      queued.map((inputId) => ({ _tag: 'InputWithdrawn', inputId })),
      undefined,
      queuedOnly ? undefined : cancellationGuard(source, threadId),
    )

    return saved.length ? 'withdrawn' : 'denied'
  }

  const runId = queuedOnly ? undefined : exclusiveRequestRun(events, inputId)

  return runId === undefined ? 'unchanged' : { runId, origin: source ? { source } : {} }
})

type LiveOwner = {
  readonly control: ThreadControl
  readonly pausedRuns: Map<ThreadId, Run>
  readonly cells: CodeModeCells['Service']
}

type Cancellation = {
  readonly result: AgentCancellationResult
  readonly done?: Run['done']
}

const matchesRun = (runId: RunId, requested: RunId | undefined) =>
  requested === undefined || requested === runId

const cancelIdle = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  { runId: requested, origin }: Target,
  owner?: LiveOwner,
): Effect.fn.Return<Cancellation, ThreadStoreError> {
  const { runId } = projectThreadRun(events)

  if (runId === undefined || !matchesRun(runId, requested)) {
    return { result: 'unchanged' }
  }

  const paused = owner?.pausedRuns.get(threadId)
  const recovery = paused?.id === runId ? [] : [...recoveryEvents(events), ...recoverCells(events)]
  const saved = yield* recordRunCancellation(store, threadId, runId, events, origin, recovery)

  if (Option.isNone(saved)) {
    return { result: 'denied' }
  }

  if (owner) {
    owner.pausedRuns.delete(threadId)

    if (paused?.id === runId) {
      yield* Deferred.succeed(paused.cancel, undefined)
    }

    yield* owner.cells.closeRun({ threadId, runId }, 'Cancelled')
  }

  return { result: { runId } }
})

const pausedTarget = (
  target: PausedRun,
  events: ReadonlyArray<ThreadEvent>,
  owner: LiveOwner | undefined,
): NoRun | Target =>
  (owner?.control.phase._tag ?? 'Idle') === 'Idle' && target.paused(events)
    ? { runId: target.runId, origin: pausedOrigin(target) }
    : 'unchanged'

const cancellationTarget = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  target: RunTarget | AgentCancellation | undefined,
  events: ReadonlyArray<ThreadEvent>,
  owner: LiveOwner | undefined,
): Effect.Effect<NoRun | Target, ThreadStoreError> => {
  if (typeof target !== 'object') {
    return Effect.succeed({ runId: target })
  }

  return 'paused' in target
    ? Effect.succeed(pausedTarget(target, events, owner))
    : agentCancellationTarget(store, threadId, target, events)
}

export const cancelAtGate = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  target: RunTarget | AgentCancellation | undefined,
  owner?: LiveOwner,
): Effect.fn.Return<Cancellation, ThreadStoreError> {
  const events = yield* store.read(threadId)

  const requested = yield* cancellationTarget(store, threadId, target, events, owner)

  if (typeof requested === 'string') {
    return { result: requested }
  }

  const phase = owner?.control.phase

  if (!phase || phase._tag === 'Idle') {
    return yield* cancelIdle(store, threadId, events, requested, owner)
  }

  const { id: runId, done, cancel } = phase.run

  if (!matchesRun(runId, requested.runId)) {
    return { result: 'unchanged' }
  }

  if (phase._tag === 'Ended' || Deferred.isDoneUnsafe(cancel)) {
    return { result: 'unchanged', done }
  }

  const saved = yield* recordRunCancellation(store, threadId, runId, events, requested.origin)

  if (Option.isNone(saved)) {
    return { result: 'denied' }
  }

  yield* Deferred.succeed(cancel, undefined)

  yield* Deferred.succeed(phase.stop, undefined)

  return { result: { runId }, done }
})

export const cancelSavedAgent = (threadId: ThreadId, target: AgentCancellation) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    return (yield* cancelAtGate(store, threadId, target)).result
  })

const claim = (store: ThreadStore['Service'], threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const events = yield* store.read(threadId)
    const joined = inputRun(events, inputId)

    if (Option.isSome(joined) || !isQueuedInput(events, inputId)) {
      return { joined, events }
    }

    const input = submittedInput(events, inputId)

    if (input?._tag === 'InputQueued' && input.origin?.invitation) {
      const withdrawal = yield* store.append(threadId, { _tag: 'InputWithdrawn', inputId })

      return { joined: Option.none<RunId>(), events: [...events, withdrawal] }
    }

    const open = activeRun(events)
    const runId = Option.getOrElse(open, () => RunId.make(crypto.randomUUID()))

    const accepted = { _tag: 'InputAccepted', inputId, runId } as const

    if (Option.isNone(open)) {
      const result = yield* commitCancellation(store, threadId, runId, events, [accepted])

      return { joined: open, events: Option.getOrThrow(result).events }
    }

    const saved = yield* store.appendBatch(threadId, [accepted])

    return { joined: open, events: [...events, ...saved] }
  })

export const claimInput = (store: ThreadStore['Service'], threadId: ThreadId, inputId: InputId) =>
  Effect.map(claim(store, threadId, inputId), ({ joined }) => joined)

export const cancelSavedInput = (threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const { joined, events } = yield* claim(store, threadId, inputId)

    return Option.isSome(joined)
      ? yield* cancelFromHistory(store, threadId, joined.value, events)
      : cancelledRun(events, Option.getOrUndefined(inputRun(events, inputId)))
  })
