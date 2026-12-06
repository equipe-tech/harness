import { RunId } from '@harness/contracts/ids'
import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { projectTaskRun, taskFinishEvents } from './task-delegation.ts'
import { activeRun, recoverCells, recoveryEvents, submittedInput } from './thread-projections.ts'
import { projectPendingQuestion, projectPendingTasks } from './thread-status.ts'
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

  const waits: Array<ThreadEventData> = projectPendingTasks(events, runId).flatMap((task) =>
    taskFinishEvents(task, { _tag: 'Cancelled' }),
  )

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

export const withdrawInput = (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  inputId: InputId,
  events: ReadonlyArray<ThreadEvent>,
) =>
  Effect.gen(function* () {
    const accepted = projectTaskRun(events, inputId)

    if (
      Option.isSome(accepted) ||
      Option.isSome(activeRun(events)) ||
      submittedInput(events, inputId)?._tag !== 'InputQueued'
    ) {
      return accepted
    }

    const runId = RunId.make(crypto.randomUUID())

    yield* store.appendBatch(threadId, [
      { _tag: 'InputAccepted', inputId, runId },
      { _tag: 'RunCancelled', runId },
    ])

    return Option.none<RunId>()
  })

export const cancelSavedInput = (threadId: ThreadId, inputId: InputId) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const accepted = yield* withdrawInput(store, threadId, inputId, yield* store.read(threadId))

    if (Option.isSome(accepted)) {
      yield* cancelSavedRun(threadId, accepted.value)
    }
  })
