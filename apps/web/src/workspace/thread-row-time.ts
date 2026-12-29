import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { activityAge } from './thread-summary.ts'

const wakeClock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' })
const wakeDay = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })

const lifecycleTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
})

export const rowAge = ({ lifecycle, lastActivityAt }: ThreadSummary, now: number | null) => {
  if (now === null) {
    return null
  }

  if (lifecycle?.state === 'Snoozed') {
    const { until } = lifecycle

    return until === undefined
      ? null
      : (until - now < 86_400_000 ? wakeClock : wakeDay).format(until)
  }

  const at = lifecycle?.state === 'Completed' ? lifecycle.at : lastActivityAt

  return at === null ? null : activityAge(at, now)
}

export const lifecycleLabel = ({ lifecycle }: ThreadSummary) => {
  if (lifecycle?.state === 'Completed') {
    const reason = lifecycle.reason ? `, ${lifecycle.reason.toLowerCase()}` : ''

    return `Completed ${lifecycleTime.format(lifecycle.at)}${reason}`
  }

  if (lifecycle?.state === 'Snoozed') {
    return lifecycle.until === undefined
      ? 'Snoozed indefinitely'
      : `Snoozed until ${lifecycleTime.format(lifecycle.until)}`
  }

  return undefined
}
