import { ThreadId } from '@harness/contracts/ids'
import { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { threadStatusLabel } from '#components/ThreadStatus'

import { isArchived, isWorker } from '../workspace/thread-summary.ts'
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
  archived: Schema.Boolean,
})

export type ObservedThread = typeof ObservedThread.Type

export const ThreadStatuses = Schema.Record(Schema.String, ThreadSummary.fields.status)

export type ThreadStatuses = typeof ThreadStatuses.Type

export const observedThreads = ({ threads }: Workspace): ReadonlyArray<ObservedThread> =>
  threads.flatMap((thread) =>
    isWorker(thread)
      ? []
      : [{ id: thread.id, status: thread.status, archived: isArchived(thread) }],
  )

export const observedThreadsKey = (threads: ReadonlyArray<ObservedThread>) =>
  `thread-statuses-${threads.map(({ id, status, archived }) => `${id}:${status}:${archived}`).join(',')}`

export const threadStatuses = (threads: ReadonlyArray<ObservedThread>): ThreadStatuses =>
  Object.fromEntries(threads.map(({ id, status }) => [id, status]))

const alertStatus = (
  previous: ThreadSummary['status'] | undefined,
  current: ThreadSummary['status'],
): ThreadAlert['status'] | undefined => {
  if (previous === current || (previous === 'Idle' && current === 'Done')) {
    return undefined
  }

  if (current === 'Done' || current === 'Waiting' || current === 'Failed') {
    return current
  }

  return current === 'Idle' && (previous === 'Running' || previous === 'Waiting')
    ? 'Done'
    : undefined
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

  return threads.flatMap(({ id, status, archived }) => {
    const alert = archived ? undefined : alertStatus(previous[id], status)

    return alert === undefined ? [] : [{ id, status: alert }]
  })
}

const pageInView = () => document.visibilityState === 'visible' && document.hasFocus()

const showNotification = ({ id, status }: ThreadAlert) =>
  Effect.try(() => {
    if (
      typeof Notification === 'undefined' ||
      Notification.permission !== 'granted' ||
      pageInView()
    ) {
      return
    }

    const notification = new Notification('Harness', { body: threadStatusLabel[status], tag: id })

    notification.onclick = () => {
      window.focus()

      notification.close()
    }
  }).pipe(Effect.ignore)

export class AnnounceThread extends Command.Service<AnnounceThread>()('settings/AnnounceThread', {
  args: { alert: ThreadAlert, notify: Schema.Boolean, sound: CompletionSound },
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ alert, notify, sound }) =>
      Effect.andThen(notify ? showNotification(alert) : Effect.void, playCompletionSound(sound)),
    ),
  )
}
