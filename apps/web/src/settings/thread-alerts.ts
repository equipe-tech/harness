import type { ThreadId } from '@harness/contracts/ids'
import { TeamLimitPause } from '@harness/contracts/team-limit'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import {
  attentionStatus,
  isArchived,
  isLifecycleHidden,
  isWorker,
} from '../workspace/thread-summary.ts'
import type { Preferences } from './preferences.ts'

type ThreadAlert = {
  readonly id: ThreadId
  readonly status: NonNullable<ThreadSummary['alert']>['kind']
}

const ObservedStatus = Schema.Struct({
  archived: Schema.optionalKey(Schema.Boolean),
  hidden: Schema.optionalKey(Schema.Boolean),
  alert: ThreadSummary.fields.alert,
  status: ThreadSummary.fields.status,
  activity: ThreadSummary.fields.lastActivityAt,
  limit: Schema.optionalKey(TeamLimitPause),
})

type ObservedStatus = typeof ObservedStatus.Type

type ObservedThread = ObservedStatus & { readonly id: ThreadId; readonly archived: boolean }

export const ThreadStatuses = Schema.Record(Schema.String, ObservedStatus)

export type ThreadStatuses = typeof ThreadStatuses.Type

export const observedThreads = ({ threads }: Workspace): ReadonlyArray<ObservedThread> =>
  threads.flatMap((thread) =>
    isWorker(thread)
      ? []
      : [
          {
            id: thread.id,
            status: thread.status,
            activity: thread.lastActivityAt,
            archived: isArchived(thread),
            hidden: isLifecycleHidden(thread),
            ...(thread.alert !== undefined && { alert: thread.alert }),
          },
        ],
  )

export const observedThreadsKey = (threads: ReadonlyArray<ObservedThread>) =>
  `thread-statuses-${threads.map(({ id, status, activity, archived, hidden, alert }) => `${id}:${status}:${activity}:${archived}:${hidden}:${alert === null ? 'none' : alert?.sequence}`).join(',')}`

const teamLimit = ({ alert, archived, hidden }: ObservedStatus) =>
  alert?.kind === 'Failed' && !archived && !hidden ? alert.teamLimit : undefined

const resetDrift = 5 * 60_000

const sameLimit = (seen: TeamLimitPause, { account, window, resetsAt }: TeamLimitPause) =>
  seen.account === account &&
  seen.window === window &&
  Math.abs(seen.resetsAt - resetsAt) < resetDrift

export const threadStatuses = (
  threads: ReadonlyArray<ObservedThread>,
  previous: ThreadStatuses | null,
): ThreadStatuses => ({
  ...previous,
  ...Object.fromEntries(
    threads.map(({ id, ...current }) => {
      const limit = teamLimit(current) ?? previous?.[id]?.limit

      return [id, { ...current, ...(limit && { limit }) }]
    }),
  ),
})

const unreadAgain = (previous: ObservedStatus | undefined, current: ObservedStatus) =>
  previous?.status === 'Idle' && current.status === 'Done' && previous.activity === current.activity

const legacyStatus = (
  previous: ObservedStatus | undefined,
  current: ObservedStatus,
): ThreadAlert['status'] | undefined => {
  if (previous?.status === current.status || unreadAgain(previous, current)) {
    return undefined
  }

  const ended = previous?.status === 'Running' || previous?.status === 'Waiting'

  return (
    attentionStatus(current.status) ?? (current.status === 'Idle' && ended ? 'Done' : undefined)
  )
}

const alertStatus = (previous: ObservedStatus | undefined, current: ObservedStatus) => {
  const { alert } = current

  if (alert === undefined) {
    return legacyStatus(previous, current)
  }

  if (!alert || previous?.archived || current.status === 'Idle') {
    return undefined
  }

  return previous?.alert?.kind === alert.kind && previous.alert.sequence === alert.sequence
    ? undefined
    : alert.kind
}

export const allowsThreadAlert = (status: ThreadAlert['status'], preferences: Preferences) =>
  !preferences.attentionOnly || status !== 'Done'

export const threadAlerts = (
  threads: ReadonlyArray<ObservedThread>,
  previous: ThreadStatuses | null,
  preview: boolean,
  preferences: Preferences,
): ReadonlyArray<ThreadAlert> => {
  const { systemNotifications, inAppNotifications, completionSound } = preferences

  if (
    previous === null ||
    preview ||
    (!systemNotifications && !inAppNotifications && completionSound === 'None')
  ) {
    return []
  }

  const announced = Object.values(previous).flatMap(({ limit }) => limit ?? [])

  return threads.flatMap((row) => {
    const { id, archived } = row
    const alert = archived || row.hidden ? undefined : alertStatus(previous[id], row)

    if (alert === undefined || !allowsThreadAlert(alert, preferences)) {
      return []
    }

    const limit = teamLimit(row)

    if (limit && announced.some((seen) => sameLimit(seen, limit))) {
      return []
    }

    if (limit) {
      announced.push(limit)
    }

    return [{ id, status: alert }]
  })
}
