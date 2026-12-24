import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { String as Str } from 'effect'

import { counted } from './count-label.ts'
import { activityAge } from './thread-summary.ts'

const runningDetail = ({ starting, runStartedAt }: ThreadSummary, now: number | null) => {
  if (starting) {
    return 'Starting'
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
  alert?.kind === 'Failed'
    ? `${alert.paused ? 'Paused' : 'Failed'} · ${Str.noCase(alert.reason)}`
    : 'Failed'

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
