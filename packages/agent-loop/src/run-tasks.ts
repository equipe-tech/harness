import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'

export type DelegatedTask = Extract<ThreadEvent, { _tag: 'TaskDelegated' }>

export type WorkerCall = Extract<ThreadEvent, { _tag: 'TaskDelegated' | 'WorkerMessaged' }>

export type OpenTask = {
  readonly task: DelegatedTask
  readonly calls: ReadonlyArray<WorkerCall>
  readonly pending: WorkerCall | undefined
}

type ClosedTask = OpenTask & { readonly closedAt: number }

type TaskEvent = Extract<
  ThreadEvent,
  { _tag: 'TaskDelegated' | 'WorkerMessaged' | 'TaskAsked' | 'TaskFinished' }
>

export type RunTasks = {
  readonly open: ReadonlyMap<ToolCallId, OpenTask>
  readonly closed: ReadonlyArray<ClosedTask>
}

export const emptyRunTasks: RunTasks = { open: new Map(), closed: [] }

export const isTaskEvent = (event: ThreadEvent): event is TaskEvent =>
  event._tag === 'TaskDelegated' ||
  event._tag === 'WorkerMessaged' ||
  event._tag === 'TaskAsked' ||
  event._tag === 'TaskFinished'

const advanceTask = (
  open: ReadonlyMap<ToolCallId, OpenTask>,
  event: Exclude<TaskEvent, { _tag: 'TaskFinished' }>,
): OpenTask | undefined => {
  if (event._tag === 'TaskDelegated') {
    return { task: event, calls: [event], pending: event }
  }

  if (event._tag === 'TaskAsked') {
    const asked = open.get(event.toolCallId)

    return asked && { ...asked, pending: undefined }
  }

  const messaged = Array.from(open.values()).find(({ task }) => task.worker === event.worker)

  return messaged && { ...messaged, calls: [...messaged.calls, event], pending: event }
}

export const advanceRunTasks = (tasks: RunTasks, event: TaskEvent, index: number): RunTasks => {
  const task =
    event._tag === 'TaskFinished'
      ? tasks.open.get(event.toolCallId)
      : advanceTask(tasks.open, event)

  if (task === undefined) {
    return tasks
  }

  const open = new Map(tasks.open)

  if (event._tag === 'TaskFinished') {
    open.delete(event.toolCallId)

    return { open, closed: [...tasks.closed, { ...task, closedAt: index }] }
  }

  open.set(task.task.toolCallId, task)

  return { open, closed: tasks.closed }
}

export const foldRunTasks = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) => {
  let tasks = emptyRunTasks

  for (const [index, event] of events.entries()) {
    if (isTaskEvent(event) && event.runId === runId) {
      tasks = advanceRunTasks(tasks, event, index)
    }
  }

  return tasks
}

export const runTaskLists = ({ open, closed }: RunTasks) => ({
  open: Array.from(open.values()),
  closed,
})
