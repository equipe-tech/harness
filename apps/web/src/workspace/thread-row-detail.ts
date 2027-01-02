import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { String as Str } from 'effect'

import { threadStatusLabel } from '#components/ThreadStatus'

import { counted } from './count-label.ts'
import { activityAge, waitText } from './thread-summary.ts'

const runningDetail = (thread: ThreadSummary, now: number | null) => {
  const { starting, runStartedAt } = thread
  const wait = waitText(thread)

  if (starting) {
    return 'Starting'
  }

  if (wait !== undefined) {
    return wait
  }

  return typeof runStartedAt === 'number' && now !== null
    ? `Running · ${activityAge(runStartedAt, now)}`
    : 'Running'
}

const waitingDetail = ({ alert }: ThreadSummary) =>
  alert?.kind === 'Waiting'
    ? `Waiting for you · ${counted(alert.count, 'question')}`
    : 'Waiting for you'

const failedDetail = ({ alert }: ThreadSummary) =>
  alert?.kind === 'Failed' && alert.teamLimit
    ? `Paused · team limit of ${alert.teamLimit.percent}% reached`
    : alert?.kind === 'Failed'
      ? `${alert.paused ? 'Paused' : 'Failed'} · ${Str.noCase(alert.reason)}`
      : 'Failed'

export const lastActive = ({ lastActivityAt }: ThreadSummary, now: number | null) =>
  lastActivityAt === null || now === null ? undefined : activityAge(lastActivityAt, now)

export const threadRowDetail = (thread: ThreadSummary, now: number | null) => {
  switch (thread.status) {
    case 'Idle':
      return null
    case 'Done':
      return 'Finished'
    case 'Running':
      return runningDetail(thread, now)
    case 'Waiting':
      return waitingDetail(thread)
    case 'Failed':
      return failedDetail(thread)
  }
}

export const projectRowDetail = (thread: ThreadSummary, now: number | null) => {
  const detail = threadRowDetail(thread, now)
  const age = lastActive(thread, now)

  if (detail === null) {
    return age === undefined ? threadStatusLabel.Idle : `${age} ago`
  }

  return thread.status === 'Done' && age !== undefined ? `${detail} · ${age}` : detail
}
