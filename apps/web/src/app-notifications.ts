import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { viewedCoordinator, viewedSideChat } from './app-attention.ts'
import { AppDef } from './app-definition.ts'
import { dismissedUpdateToast, openedUpdateToast } from './app-desktop-update.ts'
import { listedThread } from './app-queries.ts'
import { openedSettings } from './app-settings.ts'
import { openThread } from './app-sheet.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage, foreground } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'
import { isUpdateToast } from './desktop-update-status.ts'
import { AnnounceThread } from './settings/announce-thread.ts'
import type { Preferences } from './settings/preferences.ts'
import type { QuotaNotice } from './settings/quota-alerts.ts'
import { AnnounceQuota, CloseQuota } from './settings/quota-alerts.ts'
import {
  allowsThreadAlert,
  observedThreads,
  observedThreadsKey,
  threadAlerts,
  threadStatuses,
} from './settings/thread-alerts.ts'
import { remoteEnvironment } from './workspace/environments.ts'
import { activeCoordinator, isArchived, isSideChat } from './workspace/thread-summary.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

type Open = AppModel['openAlerts'][number]

type Scope = Parameters<typeof viewedCoordinator>[0]

const channelFor = (model: AppModel) => {
  const { preferences } = model

  if (foreground(model)) {
    return preferences.inAppNotifications ? 'Toast' : 'Sound'
  }

  return preferences.systemNotifications ? 'System' : 'Sound'
}

const viewedChats = (scope: Scope) =>
  new Set<ThreadId | null>([viewedCoordinator(scope), viewedSideChat(scope)])

const alertable = ({ workspace }: Scope['queries'], model: AppModel, row: ThreadSummary) =>
  isSideChat(row)
    ? !isArchived(row, model.archives[row.id]) &&
      listedThread(workspace, row.coordinator ?? null) !== undefined
    : activeCoordinator(row, model.archives[row.id])

const alertKey = (id: ThreadId, row: ThreadSummary) =>
  row.alert ? `thread:${row.alert.kind}:${row.alert.sequence}:${id}` : `legacy:${row.status}:${id}`

const canShow = ({ channel }: Open, preferences: Preferences) =>
  channel === 'Toast' ? preferences.inAppNotifications : preferences.systemNotifications

const stillCurrent = ({ model, queries }: Scope, open: Open) => {
  const { workspace } = queries

  if (
    connectedWorkspace(workspace) === undefined ||
    !allowsThreadAlert(open.status, model.preferences)
  ) {
    return false
  }

  const row = listedThread(workspace, open.id)

  return (
    row !== undefined &&
    alertable(queries, model, row) &&
    (row.alert === undefined || (row.alert !== null && row.status !== 'Idle')) &&
    alertKey(open.id, row) === open.key
  )
}

const finished = (key: string) => AppMessage.DismissedAlert({ key })

export const retiredAlerts = (scope: Scope) => {
  const { model } = scope

  if (model.openAlerts.length === 0) {
    return []
  }

  const viewed = viewedChats(scope)

  return model.openAlerts
    .filter(
      (open) =>
        open.channel !== 'Sound' &&
        (viewed.has(open.id) ||
          !canShow(open, model.preferences) ||
          !stillCurrent(scope, open) ||
          (open.channel === 'System' && open.level !== model.preferences.notificationContent)),
    )
    .map(({ key }) => Subscription.make(`retire-${key}`, Stream.make(finished(key))))
}

export const threadStatusSubscription = (workspace: WorkspaceResult) => {
  if (!AsyncResult.isSuccess(workspace) || workspace.value.reconnecting) {
    return false
  }

  const { preview } = workspace.value
  const threads = observedThreads(workspace.value)

  return Subscription.make(
    `${observedThreadsKey(threads)}-${preview}`,
    Stream.make(AppMessage.ObservedThreads()),
  )
}

const observed = AppDef.update('ObservedThreads', ($) => {
  const {
    model,
    queries: { workspace },
  } = $

  if (!AsyncResult.isSuccess(workspace) || workspace.value.reconnecting) {
    return model
  }

  const { preview } = workspace.value
  const threads = observedThreads(workspace.value)

  const { preferences } = model
  const viewed = viewedChats($)
  const channel = channelFor(model)
  const level = channel === 'Toast' ? 'Preview' : preferences.notificationContent

  const alerts =
    channel === 'Sound' && preferences.completionSound === 'None'
      ? []
      : threadAlerts(threads, model.threadStatuses, preview, preferences)

  const fresh = alerts.flatMap(({ id, status }) => {
    const row = listedThread(workspace, id)

    if (!row || viewed.has(id) || !alertable($.queries, model, row)) {
      return []
    }

    const key = alertKey(id, row)

    const content = {
      status,
      ...(row.alert !== undefined && { alert: row.alert }),
      title: isSideChat(row) ? `Side chat: ${row.title}` : row.title,
      projectName: row.projectName,
      provider: row.provider,
      level,
    }

    const open: Open = { key, id, channel, level, status }
    const environment = remoteEnvironment(model)

    const notice = {
      id,
      key,
      channel: open.channel,
      content,
      sound: preferences.completionSound,
      ...(environment && { environment: environment.id }),
    }

    const command = AnnounceThread.make(notice).pipe(
      Command.map((clicked) =>
        clicked === null ? finished(key) : AppMessage.OpenedAlert({ key }),
      ),
    )

    return { open, command }
  })

  return $.evolve({
    threadStatuses: threadStatuses(threads, model.threadStatuses),
    openAlerts: [...model.openAlerts, ...fresh.map(({ open }) => open)],
  }).run(...fresh.map(({ command }) => command))
})

const dismissed = AppDef.update('DismissedAlert', ($, message) => {
  const { key } = message

  if (isUpdateToast(key)) {
    return dismissedUpdateToast($, message)
  }

  if (!$.model.openAlerts.some((open) => open.key === key)) {
    return $.model
  }

  return $.evolve({ openAlerts: (alerts) => alerts.filter((open) => open.key !== key) }).run(
    Command.interrupt(AnnounceThread, { key }),
  )
})

const opened = AppDef.update('OpenedAlert', ($, message) => {
  const { key } = message

  if (isUpdateToast(key)) {
    return openedUpdateToast($, message)
  }

  if (key.startsWith('quota:')) {
    return $.evolve({ ...openedSettings($.model), settings: 'Usage', usageView: 'Limits' }).run(
      CloseQuota.make({ key }).pipe(Command.asNoop),
    )
  }

  const open = $.model.openAlerts.find((alert) => alert.key === key)

  if (open && $.model.parked && $.model.environments && stillCurrent($, open)) {
    return $.emit(AppMessage.ChoseEnvironment({ id: $.model.environments.active, thread: open.id }))
  }

  return open && stillCurrent($, open)
    ? $.combine(
        ($) => dismissed($, finished(key)),
        ($) => pickedThread($, AppMessage.PickedThread({ id: open.id })),
      )
    : dismissed($, finished(key))
})

const pausedAtLimit = (alert: ThreadSummary['alert'], sequence: number) =>
  alert?.kind === 'Failed' &&
  alert.reason === 'UsageLimitReached' &&
  alert.paused &&
  alert.sequence === sequence

const viewingLimit = (scope: Scope, limit: NonNullable<typeof QuotaNotice.Type.exhausted>) => {
  const thread = openThread(scope.queries.thread, viewedCoordinator(scope))
  const pause = thread?.quotaResume

  if (!thread || !pause?.schedule || pause.account !== limit.account) {
    return false
  }

  const alert = listedThread(scope.queries.workspace, thread.id)?.alert

  return (
    thread.provider === limit.provider &&
    pausedAtLimit(alert, pause.stopSequence) &&
    pause.schedule.window === limit.window &&
    pause.schedule.resetsAt === limit.resetsAt
  )
}

const observedQuota = AppDef.update('ObservedQuota', ($, { tag, body, exhausted }) => {
  const channel = channelFor($.model)

  if (connectedWorkspace($.queries.workspace) === undefined) {
    return $.model
  }

  const { settings, usageView, usageDialogOpen } = $.model
  const viewingLimits = usageDialogOpen || (settings === 'Usage' && usageView === 'Limits')

  if (channel === 'Sound' || (channel === 'Toast' && viewingLimits)) {
    return $.model
  }

  if (exhausted && viewingLimit($, exhausted)) {
    return $.model
  }

  return $.run(
    AnnounceQuota.make({ tag, body, channel }).pipe(
      Command.map((clicked) => (clicked ? AppMessage.OpenedAlert({ key: tag }) : Component.noop)),
    ),
  )
})

export const notificationUpdates = {
  ObservedQuota: observedQuota,
  ObservedThreads: observed,
  OpenedAlert: opened,
  DismissedAlert: dismissed,
  ChangedWindowFocus: AppDef.update('ChangedWindowFocus', ($, { focused }) =>
    $.evolve({ focused }),
  ),
  ChangedVisibility: AppDef.update('ChangedVisibility', ($, { visible }) => $.evolve({ visible })),
}
