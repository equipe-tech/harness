import type { ThreadDetail, WorkStep } from '@harness/contracts/workspace-rpc'

import type { WorkMarkName } from '#components/WorkMark'

import { onlyWaits } from './thread-summary.ts'

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

type WorkerCall = 'Task' | 'WorkerMessage'

const toolActivities: Record<Exclude<Tool['kind'], WorkerCall>, string> = {
  Command: 'Running a command',
  CommandSession: 'Checking a command',
  Read: 'Reading a file',
  Edit: 'Editing files',
  Search: 'Searching',
  Files: 'Listing files',
  Recall: 'Recalling history',
  BranchRename: 'Renaming the branch',
  Script: 'Running a script',
  Question: 'Asking a question',
  Other: 'Calling a tool',
}

const taskActivity = (tasks: number) =>
  tasks === 1 ? 'Waiting for a task' : `Waiting for ${tasks} tasks`

export const runActivity = ({ runningTools = [], streaming }: ThreadDetail) => {
  if (streaming) {
    return 'Writing'
  }

  const latest = runningTools.at(-1)

  if (latest === 'Task' || latest === 'WorkerMessage') {
    return taskActivity(
      runningTools.filter((kind) => kind === 'Task' || kind === 'WorkerMessage').length,
    )
  }

  return latest === undefined ? 'Thinking' : toolActivities[latest]
}

export const runActivityMark = (thread: ThreadDetail): WorkMarkName => {
  if (onlyWaits(thread)) {
    return 'Waiting'
  }

  return thread.streaming ? 'Writing' : (thread.runningTools?.at(-1) ?? 'Thinking')
}

export const retryWait = ({ runningTools = [], streaming, timeline }: ThreadDetail) => {
  const last = timeline.findLast(
    (entry) => entry._tag !== 'ThreadNotice' && entry._tag !== 'RoomPosts',
  )

  const step = last?._tag === 'Work' ? last.steps.at(-1) : undefined

  return step?._tag === 'Retry' && !streaming && runningTools.length === 0 ? step.retryAt : null
}
