import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { threadStatusLabel } from '#components/ThreadStatus'

import type { ArchiveChange } from './components/ThreadArchive.ts'

type Placed = Pick<ThreadSummary, 'coordinator' | 'sideChat'>

export const hasParent = ({ coordinator }: Pick<ThreadSummary, 'coordinator'>) =>
  coordinator !== undefined

export const isSideChat = ({ coordinator, sideChat }: Placed) =>
  coordinator !== undefined && sideChat !== undefined

export const isWorker = (thread: Placed) => hasParent(thread) && !isSideChat(thread)

export const isArchived = (thread: ThreadSummary, change?: ArchiveChange) =>
  change?.target ? change.target === 'Archived' : thread.archivedAt !== undefined

export const isRunning = ({ status, waitingFor }: ThreadSummary) =>
  status === 'Running' && waitingFor === undefined

export const hasOpenRun = (thread: ThreadSummary) =>
  isRunning(thread) || thread.status === 'Waiting'

export const keepsRunOpen = (thread: ThreadSummary) =>
  hasOpenRun(thread) || (thread.alert?.kind === 'Failed' && thread.alert.paused)

export const onlyWaits = ({ status, waitingFor, boardWait }: ThreadSummary) =>
  status === 'Running' && (waitingFor !== undefined || boardWait !== undefined)

type Labeled = Pick<ThreadSummary, 'status'> & {
  readonly alert?: ThreadSummary['alert'] | undefined
}

export const pausedAtLimit = ({ status, alert }: Labeled) =>
  status === 'Failed' && alert?.kind === 'Failed' && alert.teamLimit !== undefined

export const threadLabel = (thread: Labeled) =>
  pausedAtLimit(thread) ? 'Paused' : threadStatusLabel[thread.status]

export const waitText = ({
  waitingFor,
  boardWait,
}: Pick<ThreadSummary, 'waitingFor' | 'boardWait'>) => {
  if (boardWait !== undefined) {
    return `Waiting ${boardWait}`
  }

  if (waitingFor === undefined) {
    return
  }

  const [name, ...others] = waitingFor

  return `Waiting for ${name}${others.length > 0 ? ` and ${others.length} more` : ''}`
}

export const isLifecycleHidden = ({ lifecycle }: ThreadSummary) =>
  lifecycle?.state === 'Completed' || lifecycle?.state === 'Snoozed'

export const activeCoordinator = (thread: ThreadSummary, change?: ArchiveChange) =>
  !hasParent(thread) && !isArchived(thread, change) && !isLifecycleHidden(thread)

export const archiveState = (
  thread: ThreadSummary,
  change: ArchiveChange | undefined,
  summary = thread,
) => {
  const archived = isArchived(summary, change)
  const busy = change?.sending === true

  return { archived, busy, archiveDisabled: busy || (!archived && hasOpenRun(thread)) }
}

type Attention = Extract<ThreadSummary['status'], 'Done' | 'Waiting' | 'Failed'>

export const attentionStatus = (status: ThreadSummary['status']): Attention | undefined =>
  status === 'Done' || status === 'Waiting' || status === 'Failed' ? status : undefined

export const unreadResult = (thread: ThreadSummary) =>
  thread.status === 'Done' || (thread.status === 'Failed' && thread.unseenFailure !== false)

export const canMarkUnread = (thread: ThreadSummary) =>
  !isArchived(thread) &&
  (thread.status === 'Idle' || (thread.status === 'Failed' && thread.unseenFailure === false))

export const needsAttention = (thread: ThreadSummary) =>
  !thread.starting &&
  activeCoordinator(thread) &&
  (thread.status === 'Waiting' || unreadResult(thread))

export const activityAge = (timestamp: number, now: number) => {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000))

  if (seconds < 60) {
    return `${seconds}s`
  }

  const minutes = Math.floor(seconds / 60)

  if (minutes < 60) {
    return `${minutes}m`
  }

  const hours = Math.floor(minutes / 60)

  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

export const latestFirst = (threads: ReadonlyArray<ThreadSummary>) =>
  threads.toSorted((left, right) => (right.position ?? 0) - (left.position ?? 0))

export const pinnedFirst = (threads: ReadonlyArray<ThreadSummary>) =>
  threads.some(({ pinnedAt }) => pinnedAt !== undefined)
    ? [
        ...threads.filter(({ pinnedAt }) => pinnedAt !== undefined),
        ...threads.filter(({ pinnedAt }) => pinnedAt === undefined),
      ]
    : threads
