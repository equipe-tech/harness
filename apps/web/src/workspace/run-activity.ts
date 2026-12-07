import type { ThreadDetail, WorkStep } from '@harness/contracts/workspace-rpc'

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

const toolActivities: Record<Exclude<Tool['kind'], 'Task'>, string> = {
  Command: 'Running a command',
  CommandSession: 'Checking a command',
  Read: 'Reading a file',
  Edit: 'Editing files',
  Search: 'Searching',
  Files: 'Listing files',
  Recall: 'Recalling history',
  Script: 'Running a script',
  Question: 'Asking a question',
  Other: 'Calling a tool',
}

const taskActivity = (tasks: number) =>
  tasks === 1 ? 'Waiting for a task' : `Waiting for ${tasks} tasks`

export const runActivity = ({ runningTools = [], streaming, timeline }: ThreadDetail) => {
  if (streaming) {
    return 'Writing'
  }

  const latest = runningTools.at(-1)

  if (latest === 'Task') {
    return taskActivity(runningTools.filter((kind) => kind === 'Task').length)
  }

  if (latest !== undefined) {
    return toolActivities[latest]
  }

  const last = timeline.at(-1)

  return last?._tag === 'Work' && last.open && last.steps.at(-1)?._tag === 'Retry'
    ? 'Retrying'
    : 'Thinking'
}
