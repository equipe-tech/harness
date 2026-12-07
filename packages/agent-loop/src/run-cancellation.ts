import { RunId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { closeOpenTasks } from './task-delegation.ts'
import { activeRun, isQueuedInput, recoverCells, recoveryEvents } from './thread-projections.ts'
import { projectPendingQuestion } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

export const recoverRun = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
) =>
  Effect.forEach([...recoveryEvents(events), ...recoverCells(events)], (event) =>
    store.append(threadId, event),
  )

export const recordRunCancellation = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  runId: RunId,
  events: ReadonlyArray<ThreadEvent>,
) => {
  const question = projectPendingQuestion(events)

  const waits = [...closeOpenTasks(events, runId)]

  if (question?.runId === runId) {
    waits.push({
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: question.toolCallId,
      outcome: { _tag: 'Cancelled' },
    })
  }

  return store
    .appendBatch(threadId, [...waits, { _tag: 'RunCancelled', runId }])
    .pipe(Effect.asVoid)
}

export const cancelSavedRun = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const events = yield* store.read(threadId)

    if (Option.getOrUndefined(activeRun(events)) !== runId) {
      return
    }

    yield* recoverRun(store, threadId, events)

    yield* recordRunCancellation(store, threadId, runId, events)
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

export const claimInput = (store: ThreadStore['Service'], threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const events = yield* store.read(threadId)
    const joined = inputRun(events, inputId)

    if (Option.isSome(joined) || !isQueuedInput(events, inputId)) {
      return joined
    }

    const open = activeRun(events)
    const runId = Option.getOrElse(open, () => RunId.make(crypto.randomUUID()))

    yield* store.appendBatch(threadId, [
      { _tag: 'InputAccepted', inputId, runId },
      ...(Option.isNone(open) ? [{ _tag: 'RunCancelled', runId } as const] : []),
    ])

    return open
  })

export const cancelSavedInput = (threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const joined = yield* claimInput(store, threadId, inputId)

    if (Option.isSome(joined)) {
      yield* cancelSavedRun(threadId, joined.value)
    }
  })
