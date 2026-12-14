import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { threadStatusLabel } from '#components/ThreadStatus'

import { attentionStatus, isArchived, isWorker } from '../workspace/thread-summary.ts'
import { playCompletionSound } from './completion-sound.ts'
import { CompletionSound } from './preferences.ts'
import type { Preferences } from './preferences.ts'

const ThreadAlert = Schema.Struct({
  id: ThreadId,
  status: Schema.Literals(['Done', 'Waiting', 'Failed']),
})

type ThreadAlert = typeof ThreadAlert.Type

export const ObservedThread = Schema.Struct({
  id: ThreadId,
  status: ThreadSummary.fields.status,
  activity: ThreadSummary.fields.lastActivityAt,
  archived: Schema.Boolean,
})

export type ObservedThread = typeof ObservedThread.Type

const ObservedStatus = Schema.Struct({
  status: ThreadSummary.fields.status,
  activity: ThreadSummary.fields.lastActivityAt,
})

type ObservedStatus = typeof ObservedStatus.Type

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
          },
        ],
  )

export const observedThreadsKey = (threads: ReadonlyArray<ObservedThread>) =>
  `thread-statuses-${threads.map(({ id, status, activity, archived }) => `${id}:${status}:${activity}:${archived}`).join(',')}`

export const threadStatuses = (
  threads: ReadonlyArray<ObservedThread>,
  previous: ThreadStatuses | null,
): ThreadStatuses => ({
  ...previous,
  ...Object.fromEntries(threads.map(({ id, status, activity }) => [id, { status, activity }])),
})

const unreadAgain = (previous: ObservedStatus | undefined, current: ObservedStatus) =>
  previous?.status === 'Idle' && current.status === 'Done' && previous.activity === current.activity

const alertStatus = (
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

export const threadAlerts = (
  threads: ReadonlyArray<ObservedThread>,
  previous: ThreadStatuses | null,
  preview: boolean,
  { systemNotifications, completionSound }: Preferences,
): ReadonlyArray<ThreadAlert> => {
  if (previous === null || preview || (!systemNotifications && completionSound === 'None')) {
    return []
  }

  return threads.flatMap(({ id, status, activity, archived }) => {
    const alert = archived ? undefined : alertStatus(previous[id], { status, activity })

    return alert === undefined ? [] : [{ id, status: alert }]
  })
}

const pageInView = () => document.visibilityState === 'visible' && document.hasFocus()

const openNotification = ({ id, status }: ThreadAlert) =>
  Effect.try(() =>
    typeof Notification === 'undefined' || Notification.permission !== 'granted' || pageInView()
      ? null
      : new Notification('Harness', { body: threadStatusLabel[status], tag: id, silent: true }),
  )

const clickOf = (notification: Notification, id: ThreadId) =>
  Effect.callback<ThreadId | null>((resume) => {
    notification.onclick = () => {
      resume(Effect.succeed(id))

      window.focus()

      notification.close()
    }

    notification.onclose = () => resume(Effect.succeed(null))

    notification.onerror = () => resume(Effect.succeed(null))

    return Effect.sync(() => notification.close())
  })

const showNotification = (alert: ThreadAlert) =>
  openNotification(alert).pipe(
    Effect.flatMap((notification) =>
      notification === null ? Effect.succeed(null) : clickOf(notification, alert.id),
    ),
    Effect.orElseSucceed(() => null),
  )

export class AnnounceThread extends Command.Service<AnnounceThread>()('settings/AnnounceThread', {
  args: { ...ThreadAlert.fields, notify: Schema.Boolean, sound: CompletionSound },
  success: Schema.NullOr(ThreadId),
  mode: 'switch',
  group: ['id'],
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ id, status, notify, sound }) =>
      playCompletionSound(sound).pipe(
        Effect.andThen(notify ? showNotification({ id, status }) : Effect.succeed(null)),
      ),
    ),
  )
}
