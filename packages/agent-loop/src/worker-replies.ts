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

type CollectedReply = {
  readonly threadId: ThreadId
  readonly task: DelegatedTask
  readonly call: WorkerCall
  readonly reply: WorkerReply
}

export const commitWorkerReply = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  project: ToolOutcomeProjection,
  { threadId, task, call, reply }: CollectedReply,
) {
  const output = captureOutput()

  const outcome = yield* project(reply.outcome, {
    threadId,
    runId: call.runId,
    toolCallId: call.toolCallId,
  }).pipe(Effect.provideService(RetainToolOutput, output.retain))

  return yield* store.appendBatch(
    threadId,
    replyEvents(task, call, reply, outcome),
    output.forOutcome(outcome),
  )
})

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

      return yield* commitWorkerReply(store, project, {
        threadId,
        task,
        call: pending,
        reply: reply.value,
      })
    }),
  )

  return appendHistory(history, collected.flat())
})
