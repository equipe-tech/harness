import { RunId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Deferred, Effect, Option, RcMap, Ref } from 'effect'

import type { CodeModeCells } from './code-mode-cells.ts'
import { withdrawRunInterrupts } from './input-queue.ts'
import { interruptOpenResponse } from './response-lifecycle.ts'
import type { Run } from './run-response.ts'
import { closeOpenTasks } from './task-delegation.ts'
import type { ThreadControl } from './thread-control.ts'
import { activeRun, isQueuedInput, recoverCells, recoveryEvents } from './thread-projections.ts'
import { projectPendingQuestion, projectThreadRun } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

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

export const recoverRun = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
) =>
  Effect.forEach(
    [
      ...interruptOpenResponse(events, Option.getOrUndefined(activeRun(events)), 'Restart'),
      ...recoveryEvents(events),
      ...recoverCells(events),
    ],
    (event) => store.append(threadId, event),
  )

const recordRunCancellation = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
) => {
  const question = projectPendingQuestion(events)

  const waits = [
    ...interruptOpenResponse(events, runId, 'Cancellation'),
    ...withdrawRunInterrupts(events, runId),
    ...closeOpenTasks(events, runId),
  ]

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

const claimInput = (store: ThreadStore['Service'], threadId: ThreadId, inputId: InputId) =>
  Effect.map(claim(store, threadId, inputId), ({ joined }) => joined)

export const cancelSavedInput = (threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const { joined, events } = yield* claim(store, threadId, inputId)

    return Option.isSome(joined)
      ? yield* cancelFromHistory(store, threadId, joined.value, events)
      : cancelledRun(events, Option.getOrUndefined(inputRun(events, inputId)))
  })

export const makeRunCancellation = (
  store: ThreadStore['Service'],
  threads: RcMap.RcMap<ThreadId, ThreadControl>,
  cells: CodeModeCells['Service'],
  pausedRuns: Map<ThreadId, Run>,
) => {
  const cancelIdle = Effect.fnUntraced(function* (threadId: ThreadId, requested?: RunId) {
    const events = yield* store.read(threadId)
    const runId = Option.getOrUndefined(activeRun(events))

    if (runId === undefined || (requested !== undefined && runId !== requested)) {
      return
    }

    const paused = pausedRuns.get(threadId)

    const recovered = paused?.id === runId ? [] : yield* recoverRun(store, threadId, events)

    yield* recordRunCancellation(store, threadId, runId, [...events, ...recovered])

    pausedRuns.delete(threadId)

    if (paused?.id === runId) {
      yield* Deferred.succeed(paused.cancel, undefined)
    }

    yield* cells.closeRun({ threadId, runId }, 'Cancelled')
  })

  const stop = Effect.fnUntraced(function* (
    threadId: ThreadId,
    control: ThreadControl,
    requested?: RunId,
  ) {
    const phase = control.phase

    if (phase._tag === 'Idle') {
      yield* cancelIdle(threadId, requested)

      return
    }

    if (requested !== undefined && phase.run.id !== requested) {
      return
    }

    if (phase._tag !== 'Ended' && !Deferred.isDoneUnsafe(phase.run.cancel)) {
      const events = yield* store.read(threadId)

      yield* recordRunCancellation(store, threadId, phase.run.id, events)

      yield* Deferred.succeed(phase.run.cancel, undefined)

      yield* Deferred.succeed(phase.stop, undefined)
    }

    return phase.run.done
  })

  const cancelTarget = (
    threadId: ThreadId,
    target: { runId: RunId | undefined } | { inputId: InputId },
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const control = yield* RcMap.get(threads, threadId)

        const done = yield* control.gate.withPermit(
          Effect.uninterruptible(
            Effect.gen(function* () {
              if ('runId' in target) {
                return yield* stop(threadId, control, target.runId)
              }

              const joined = yield* claimInput(store, threadId, target.inputId)

              return Option.isSome(joined)
                ? yield* stop(threadId, control, joined.value)
                : undefined
            }),
          ),
        )

        if (done) {
          yield* Deferred.await(done)
        }
      }),
    )

  return {
    cancel: (threadId: ThreadId, runId?: RunId) => cancelTarget(threadId, { runId }),
    cancelInput: (threadId: ThreadId, inputId: InputId) => cancelTarget(threadId, { inputId }),
  }
}
