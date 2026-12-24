import { RunId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Effect, Option, Ref } from 'effect'

import { recoverRun } from './run-recovery.ts'
import { closeOpenTasks } from './task-delegation.ts'
import { activeRun, isQueuedInput, submittedInput } from './thread-projections.ts'
import { projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'
import { cancelThreadWaits } from './thread-waits.ts'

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

const commitCancellation = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
  before: ReadonlyArray<ThreadEventData>,
) =>
  Effect.gen(function* () {
    const saved = yield* store.appendBatch(threadId, [...before, { _tag: 'RunCancelled', runId }])
    const result = { runId, events: [...events, ...saved] }
    const receipt = yield* Effect.serviceOption(OwnedCancellation)

    if (Option.isSome(receipt)) {
      yield* Ref.set(receipt.value, Option.some(result))
    }

    return result
  })

export const recordRunCancellation = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
) => {
  const question = projectPendingQuestion(events)

  const waits = [...closeOpenTasks(events, runId), ...cancelThreadWaits(events, runId)]

  if (question?.runId === runId) {
    waits.push({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: question.toolCallId,
      outcome: { _tag: 'Cancelled' },
    })
  }

  return commitCancellation(store, threadId, runId, events, waits)
}

export const cancelledRun = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) =>
  runId !== undefined &&
  projectThreadRun(events).lastRunId === runId &&
  events.some((event) => event._tag === 'RunCancelled' && event.runId === runId)
    ? Option.some({ runId, events })
    : Option.none<CancelledRun>()

const cancelFromHistory = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
) =>
  Effect.gen(function* () {
    if (Option.getOrUndefined(activeRun(events)) !== runId) {
      return cancelledRun(events, runId)
    }

    const recovered = yield* recoverRun(store, threadId, events)

    return Option.some(
      yield* recordRunCancellation(store, threadId, runId, [...events, ...recovered]),
    )
  })

export const cancelSavedRun = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    return yield* cancelFromHistory(store, threadId, runId, yield* store.read(threadId))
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
        (event.runId === runId || event.sequence > first.sequence)) ||
      (event._tag === 'QuestionAnswered' && event.runId === runId) ||
      (event._tag === 'InputQueued' && !event.origin && event.sequence > first.sequence),
  )
}

export const agentCancellationTarget = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  inputId: InputId,
  events: ReadonlyArray<ThreadEvent>,
) {
  const input = submittedInput(events, inputId)

  if (input?._tag !== 'InputQueued' || input.origin?.kind !== 'Request') {
    return undefined
  }

  if (isQueuedInput(events, inputId)) {
    yield* store.append(threadId, { _tag: 'InputWithdrawn', inputId })

    return undefined
  }

  const { runId } = projectThreadRun(events)

  return runId && exclusiveAgentRun(events, inputId, runId) ? runId : undefined
})

export const cancelSavedAgent = (threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const events = yield* store.read(threadId)
    const target = yield* agentCancellationTarget(store, threadId, inputId, events)

    return target ? yield* cancelFromHistory(store, threadId, target, events) : Option.none()
  })

const claim = (store: ThreadStore['Service'], threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const events = yield* store.read(threadId)
    const joined = inputRun(events, inputId)

    if (Option.isSome(joined) || !isQueuedInput(events, inputId)) {
      return { joined, events }
    }

    const open = activeRun(events)
    const runId = Option.getOrElse(open, () => RunId.make(crypto.randomUUID()))

    const accepted = { _tag: 'InputAccepted', inputId, runId } as const

    if (Option.isNone(open)) {
      const result = yield* commitCancellation(store, threadId, runId, events, [accepted])

      return { joined: open, events: result.events }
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
