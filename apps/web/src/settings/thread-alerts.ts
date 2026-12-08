import { ThreadId } from '@harness/contracts/ids'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { threadStatusLabel } from '#components/ThreadStatus'

import { isArchived, isWorker } from '../workspace/components/Sidebar.ts'
import { playCompletionSound } from './completion-sound.ts'
import { CompletionSound } from './preferences.ts'
import type { Preferences } from './preferences.ts'

export const ThreadAlert = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  status: Schema.Literals(['Done', 'Waiting', 'Failed']),
  at: Schema.Natural,
})

export type ThreadAlert = typeof ThreadAlert.Type

const alertStatuses: ReadonlyArray<string> = ThreadAlert.fields.status.literals

const isAlertStatus = (status: string): status is ThreadAlert['status'] =>
  alertStatuses.includes(status)

export const threadAlerts = (
  { threads, preview }: Workspace,
  since: number | null,
  { systemNotifications, completionSound }: Preferences,
): ReadonlyArray<ThreadAlert> => {
  if (since === null || preview || (!systemNotifications && completionSound === 'None')) {
    return []
  }

  return threads.flatMap((thread) => {
    const { id, title, status, lastActivityAt } = thread

    return !isWorker(thread) &&
      !isArchived(thread) &&
      isAlertStatus(status) &&
      lastActivityAt !== null &&
      lastActivityAt > since
      ? [{ id, title, status, at: lastActivityAt }]
      : []
  })
}

export const threadAlertKey = ({ id, status, at }: ThreadAlert) => `alert-${id}-${status}-${at}`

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
