import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { activeRun, recoverCells, recoveryEvents } from './thread-projections.ts'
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
  const cancelled = { _tag: 'RunCancelled', runId } as const

  return question?.runId === runId
    ? store
        .appendBatch(threadId, [
          {
            _tag: 'ToolCallFinished',
            runId,
            toolCallId: question.toolCallId,
            outcome: { _tag: 'Cancelled' },
          },
          cancelled,
        ])
        .pipe(Effect.asVoid)
    : store.append(threadId, cancelled).pipe(Effect.asVoid)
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
