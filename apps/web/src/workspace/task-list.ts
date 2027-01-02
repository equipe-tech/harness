import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

const Step = Schema.requiredKey(ThreadDetail.fields.taskList).fields.steps.value

export type TaskStep = typeof Step.Type

export const ShownTasks = Schema.Struct({
  steps: Schema.Array(Step),
  done: Schema.Natural,
  current: Schema.NullOr(Step),
})

export type ShownTasks = typeof ShownTasks.Type

export const tasksLive = ({ runId, taskList }: Pick<ThreadDetail, 'runId' | 'taskList'>) =>
  taskList !== undefined && taskList.runId === runId

export const shownTasks = (
  thread: Pick<ThreadDetail, 'runId' | 'taskList'>,
): ShownTasks | undefined => {
  const saved = thread.taskList?.steps ?? []

  if (saved.length === 0) {
    return undefined
  }

  const steps = tasksLive(thread)
    ? saved
    : saved.map((step) =>
        step.status === 'InProgress' ? { ...step, status: 'Pending' as const } : step,
      )

  return {
    steps,
    done: steps.filter(({ status }) => status === 'Completed').length,
    current:
      steps.find(({ status }) => status === 'InProgress') ??
      steps.find(({ status }) => status === 'Pending') ??
      null,
  }
}
