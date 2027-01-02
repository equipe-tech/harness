import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Function, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { canShow, channelFor, viewedCoordinator, viewedSideChat } from './app-attention.ts'
import { AppDef, AppEvents } from './app-definition.ts'
import { dismissedUpdateToast, openedUpdateToast } from './app-desktop-update.ts'
import { listedThread } from './app-queries.ts'
import { dismissedSend, openedSend } from './app-send-issues.ts'
import { openedSettings } from './app-settings.ts'
import { openThread } from './app-sheet.ts'
import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { pickedThread } from './app-thread-navigation.ts'
import { isUpdateToast } from './desktop-update-status.ts'
import { AnnounceThread } from './settings/announce-thread.ts'
import type { QuotaNotice } from './settings/quota-alerts.ts'
import { AnnounceQuota, CloseQuota } from './settings/quota-alerts.ts'
import {
  allowsThreadAlert,
  observedThreads,
  observedThreadsKey,
  threadAlerts,
  threadStatuses,
} from './settings/thread-alerts.ts'
import { isWindowAlert } from './settings/window-toasts.ts'
import { ownEnvironment, remoteEnvironment, trustsEnvironment } from './workspace/environments.ts'
import { isSendAlert } from './workspace/send-issue.ts'
import { activeCoordinator, isArchived, isSideChat } from './workspace/thread-summary.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

type Open = AppModel['openAlerts'][number]

type Scope = Parameters<typeof viewedCoordinator>[0]

const viewedChats = (scope: Scope) =>
  new Set<ThreadId | null>([viewedCoordinator(scope), viewedSideChat(scope)])

const alertable = ({ workspace }: Scope['queries'], model: AppModel, row: ThreadSummary) =>
  isSideChat(row)
    ? !isArchived(row, model.archives[row.id]) &&
      listedThread(workspace, row.coordinator ?? null) !== undefined
    : activeCoordinator(row, model.archives[row.id])

const alertKey = (id: ThreadId, row: ThreadSummary) =>
  row.alert ? `thread:${row.alert.kind}:${row.alert.sequence}:${id}` : `legacy:${row.status}:${id}`

const stillCurrent = ({ model, queries }: Scope, open: Open) => {
  const { workspace } = queries

  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.preview ||
    !trustsEnvironment(model) ||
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
          !canShow(open.channel, model.preferences) ||
          !stillCurrent(scope, open) ||
          (open.channel === 'System' && open.level !== model.preferences.notificationContent)),
    )
    .map(({ key }) => Subscription.make(`retire-${key}`, Stream.make(finished(key))))
}

const statusSubscription = Function.memoize((workspace: Workspace) =>
  Subscription.make(
    `${observedThreadsKey(observedThreads(workspace))}-${workspace.preview}`,
    Stream.make(AppMessage.ObservedThreads()),
  ),
)

export const threadStatusSubscription = (workspace: WorkspaceResult, model: AppModel) => {
  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.reconnecting ||
    !trustsEnvironment(model)
  ) {
    return false
  }

  return statusSubscription(workspace.value)
}

const observed = AppDef.update('ObservedThreads', ($) => {
  const {
    model,
    queries: { workspace },
  } = $

  if (
    !AsyncResult.isSuccess(workspace) ||
    workspace.value.reconnecting ||
    !trustsEnvironment(model)
  ) {
    return model
  }

  const { preview } = workspace.value
  const threads = observedThreads(workspace.value)

  const { preferences } = model
  const viewed = viewedChats($)
  const channel = channelFor(model)
  const level = channel === 'Toast' ? 'Preview' : preferences.notificationContent
  const origin = model.parked ? ownEnvironment(model)?.name : undefined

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
      ...(origin && { environment: origin }),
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

  if (isWindowAlert(key)) {
    return $.emit(AppEvents.RelayedAlert({ key, action: 'Dismiss' }))
  }

  if (isUpdateToast(key)) {
    return dismissedUpdateToast($, message)
  }

  if (isSendAlert(key)) {
    return dismissedSend($, message)
  }

  if (!$.model.openAlerts.some((open) => open.key === key)) {
    return $.model
  }

  return $.evolve({ openAlerts: (alerts) => alerts.filter((open) => open.key !== key) }).run(
    Command.interrupt(AnnounceThread, { key }),
  )
})

const openedThread = AppDef.update('OpenedAlert', ($, { key }) => {
  const { model } = $
  const open = model.openAlerts.find((alert) => alert.key === key)
  const closing = finished(key)

  if (!open || !stillCurrent($, open)) {
    return dismissed($, closing)
  }

  const { environments, parked } = model

  return $.combine(
    ($) => dismissed($, closing),
    ($) =>
      parked && environments
        ? $.emit(AppMessage.ChoseEnvironment({ id: environments.active, thread: open.id }))
        : pickedThread($, AppMessage.PickedThread({ id: open.id })),
  )
})

const opened = AppDef.update('OpenedAlert', ($, message) => {
  const { key } = message

  if (isWindowAlert(key)) {
    return $.emit(AppEvents.RelayedAlert({ key, action: 'Open' }))
  }

  if (isUpdateToast(key)) {
    return openedUpdateToast($, message)
  }

  if (isSendAlert(key)) {
    return openedSend($, message)
  }

  if (key.startsWith('quota:')) {
    return $.evolve({ ...openedSettings($.model), settings: 'Usage', usageView: 'Limits' }).run(
      CloseQuota.make({ key }).pipe(Command.asNoop),
    )
  }

  return openedThread($, message)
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
