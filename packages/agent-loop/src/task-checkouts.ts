import type { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect } from 'effect'

import type { DelegatedTask } from './thread-status.ts'
import type { ToolFailure } from './tool-registry.ts'
import type { RunWait } from './worker-calls.ts'

export type IsolatedTask = {
  readonly coordinator: ThreadId
  readonly worker: ThreadId
  readonly runId: RunId
  readonly toolCallId: ToolCallId
}

export type TaskCheckouts = {
  readonly snapshot: (task: IsolatedTask) => Effect.Effect<string, ToolFailure>
  readonly describe: (task: IsolatedTask) => Effect.Effect<string>
  readonly finish: (task: IsolatedTask, partial: boolean) => Effect.Effect<string>
}

export const isolatedTask = (
  coordinator: ThreadId,
  { worker, runId, toolCallId }: Omit<IsolatedTask, 'coordinator'>,
): IsolatedTask => ({ coordinator, worker, runId, toolCallId })

export const snapshotWaits = (
  checkouts: TaskCheckouts | undefined,
  coordinator: ThreadId,
  waits: ReadonlyArray<RunWait>,
  isolated: ReadonlySet<ToolCallId>,
) =>
  Effect.forEach(waits, (wait) => {
    if (
      checkouts === undefined ||
      wait._tag !== 'TaskDelegated' ||
      !isolated.has(wait.toolCallId)
    ) {
      return Effect.succeed<ThreadEventData>(wait)
    }

    const { runId, toolCallId } = wait

    return checkouts.snapshot(isolatedTask(coordinator, wait)).pipe(
      Effect.match({
        onFailure: ({ message }): ThreadEventData => ({
          _tag: 'ToolCallFinished',
          runId,
          toolCallId,
          outcome: { _tag: 'Failed', message },
        }),
        onSuccess: (base): ThreadEventData => ({ ...wait, isolation: { base } }),
      }),
    )
  })

export const withTaskResult = (
  checkouts: TaskCheckouts | undefined,
  coordinator: ThreadId,
  task: DelegatedTask,
  outcome: ToolOutcome,
) => {
  if (checkouts === undefined || task.isolation === undefined) {
    return Effect.succeed(outcome)
  }

  return checkouts.finish(isolatedTask(coordinator, task), outcome._tag !== 'Completed').pipe(
    Effect.map((result): ToolOutcome => {
      if (outcome._tag === 'Completed') {
        return { ...outcome, content: `${result}\n\n${String(outcome.content)}` }
      }

      return outcome._tag === 'Failed'
        ? { ...outcome, message: `${result}\n\n${outcome.message}` }
        : outcome
    }),
  )
}
