import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect, Option } from 'effect'

import { appendHistory } from './history-lineage.ts'
import { captureOutput } from './retained-output.ts'
import { isolatedTask, withTaskResult } from './task-checkouts.ts'
import type { TaskCheckouts } from './task-checkouts.ts'
import { projectCallReply } from './task-delegation.ts'
import type { WorkerReply } from './task-delegation.ts'
import { projectOpenTasks } from './thread-status.ts'
import type { DelegatedTask, WorkerCall } from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import { RetainToolOutput } from './tool-output.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'

type Unstarted = { readonly _tag: 'Unstarted'; readonly outcome: ToolOutcome }

const unstarted = (message: string): Unstarted => ({
  _tag: 'Unstarted',
  outcome: { _tag: 'Failed', message },
})

const replyEvents = (
  { runId, toolCallId }: DelegatedTask,
  call: WorkerCall,
  reply: WorkerReply | Unstarted,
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
  readonly reply: WorkerReply | Unstarted
}

const commitWorkerReply = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  project: ToolOutcomeProjection,
  checkouts: TaskCheckouts | undefined,
  { threadId, task, call, reply }: CollectedReply,
) {
  const output = captureOutput()

  const finished =
    reply._tag === 'Stopped'
      ? yield* withTaskResult(checkouts, threadId, task, reply.outcome)
      : { outcome: reply.outcome, confirm: Effect.void }

  const outcome = yield* project(finished.outcome, {
    threadId,
    runId: call.runId,
    toolCallId: call.toolCallId,
  }).pipe(Effect.provideService(RetainToolOutput, output.retain))

  const saved = yield* store.appendBatch(
    threadId,
    replyEvents(task, call, reply, outcome),
    output.forOutcome(outcome),
  )

  yield* finished.confirm

  return saved
})

export const collectWorkerReplies = Effect.fnUntraced(function* (
  store: ThreadStore['Service'],
  threadId: ThreadId,
  history: ReadonlyArray<ThreadEvent>,
  project: ToolOutcomeProjection,
  checkouts?: TaskCheckouts,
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

      const failure =
        task.isolation && checkouts
          ? yield* checkouts.startFailure(isolatedTask(threadId, pending))
          : undefined

      const reply: Option.Option<WorkerReply | Unstarted> =
        failure === undefined
          ? projectCallReply(yield* store.read(pending.worker), pending)
          : Option.some(unstarted(failure))

      if (
        Option.isNone(reply) ||
        (reply.value._tag === 'Stopped' && task.isolation && checkouts === undefined)
      ) {
        return []
      }

      return yield* commitWorkerReply(store, project, checkouts, {
        threadId,
        task,
        call: pending,
        reply: reply.value,
      })
    }),
  )

  return appendHistory(history, collected.flat())
})
