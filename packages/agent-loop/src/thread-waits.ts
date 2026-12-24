import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Result } from 'effect'

import { appendHistory } from './history-lineage.ts'
import { captureOutput } from './retained-output.ts'
import { executeCoordination, waitThreadName } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import { pendingInput, userStartedRun } from './thread-projections.ts'
import { waitsForRun } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import { RetainToolOutput } from './tool-output.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'

export const cancelThreadWaits = (
  events: ReadonlyArray<ThreadEvent>,
  runId: RunId,
): ReadonlyArray<ThreadEventData> =>
  waitsForRun(events, runId).map(({ toolCallId }) => ({
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    outcome: { _tag: 'Cancelled' },
  }))

export const collectThreadWaits = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  project: ToolOutcomeProjection,
  coordination: ThreadCoordination['Service'] | undefined,
) {
  const waits = waitsForRun(history)
  const [first] = waits

  if (!first) {
    return history
  }

  if (pendingInput(history).some(({ delivery }) => delivery === 'Interrupt')) {
    const cancelled = yield* store.appendBatch(threadId, cancelThreadWaits(history, first.runId))

    return appendHistory(history, cancelled)
  }

  const saved: Array<ThreadEvent> = []

  for (const { runId, toolCallId, request } of waits) {
    const identity = { threadId, runId, toolCallId }
    const service = userStartedRun(history, runId) ? coordination : undefined

    const result = yield* Effect.result(
      executeCoordination(service, identity, waitThreadName, { request }),
    )

    if (Result.isSuccess(result) && result.success === 'pending') {
      continue
    }

    const reply: ToolOutcome = Result.isFailure(result)
      ? { _tag: 'Failed', message: result.failure.message }
      : { _tag: 'Completed', content: result.success }

    const output = captureOutput()

    const outcome = yield* project(reply, identity).pipe(
      Effect.provideService(RetainToolOutput, output.retain),
    )

    saved.push(
      yield* store.append(
        threadId,
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId,
          outcome,
        },
        output.forOutcome(outcome),
      ),
    )
  }

  return appendHistory(history, saved)
})
