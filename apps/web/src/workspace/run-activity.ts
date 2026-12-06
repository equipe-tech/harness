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

export const runActivity = ({ timeline, streaming }: ThreadDetail) => {
  if (streaming) {
    return 'Writing'
  }

  const steps = timeline.flatMap((entry) => (entry._tag === 'Work' ? entry.steps : []))

  const running = steps.flatMap((step) =>
    step._tag === 'Tool' && step.status === 'Running' ? [step.kind] : [],
  )

  const latest = running.at(-1)

  if (latest === 'Task') {
    return taskActivity(running.filter((kind) => kind === 'Task').length)
  }

  if (latest !== undefined) {
    return toolActivities[latest]
  }

  const last = timeline.at(-1)

  return last?._tag === 'Work' && last.open && last.steps.at(-1)?._tag === 'Retry'
    ? 'Retrying'
    : 'Thinking'
}
