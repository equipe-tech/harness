import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option } from 'effect'

import { appendHistory } from './history-lineage.ts'
import { captureOutput } from './retained-output.ts'
import { projectCallReply } from './task-delegation.ts'
import type { WorkerReply } from './task-delegation.ts'
import { projectOpenTasks } from './thread-status.ts'
import type { DelegatedTask, WorkerCall } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import { RetainToolOutput } from './tool-output.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'

const replyEvents = (
  { runId, toolCallId }: DelegatedTask,
  call: WorkerCall,
  reply: WorkerReply,
  outcome: ToolOutcome,
): ReadonlyArray<ThreadEventData> => [
  reply._tag === 'Asked'
    ? { _tag: 'TaskAsked', runId, toolCallId, questions: reply.questions }
    : { _tag: 'TaskFinished', runId, toolCallId },
  { _tag: 'ToolCallFinished', runId, toolCallId: call.toolCallId, outcome },
]

export const collectWorkerReplies = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  project: ToolOutcomeProjection,
) {
  const tasks = projectOpenTasks(history)

  if (tasks.length === 0) {
    return history
  }

  const collected = yield* Effect.forEach(tasks, ({ task, pending }) =>
    Effect.gen(function* () {
      if (pending === undefined) {
        return []
      }

      const reply = projectCallReply(yield* store.read(pending.worker), pending)

      if (Option.isNone(reply)) {
        return []
      }

      const output = captureOutput()

      const outcome = yield* project(reply.value.outcome, {
        threadId,
        runId: pending.runId,
        toolCallId: pending.toolCallId,
      }).pipe(Effect.provideService(RetainToolOutput, output.retain))

      return yield* store.appendBatch(
        threadId,
        replyEvents(task, pending, reply.value, outcome),
        output.forOutcome(outcome),
      )
    }),
  )

  return appendHistory(history, collected.flat())
})
