import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { listedThread, liveSidebar, selectedId } from './app-queries.ts'
import { opensNewChat, openThread } from './app-sheet.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage, foreground } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { heldUnread } from './app-thread-read.ts'
import type { OpenAlert } from './settings/announce-thread.ts'
import type { Preferences } from './settings/preferences.ts'
import {
  environmentPreview,
  isTrusted,
  otherAttention,
  ownEnvironment,
} from './workspace/environments.ts'
import { showsNormalDraft } from './workspace/new-chat-start.ts'
import type { SendIssue } from './workspace/send-issue.ts'
import { inboxCount, sidebarLists } from './workspace/sidebar-order.ts'
import { newerActivity } from './workspace/thread-read.ts'
import { coversCoordinator, shownSideChat } from './workspace/worker-panel.ts'

type Channel = (typeof OpenAlert.Type)['channel']

export const channelFor = ({ preferences, focused, visible }: AppModel): Channel => {
  if (focused && visible) {
    return preferences.inAppNotifications ? 'Toast' : 'Sound'
  }

  return preferences.systemNotifications ? 'System' : 'Sound'
}

export const canShow = (channel: Channel, preferences: Preferences) =>
  channel === 'Toast' ? preferences.inAppNotifications : preferences.systemNotifications

const pageSelection = ({ model, props, queries: { workspace } }: AppScope) => {
  const selected = selectedId(workspace, model, props.selected) ?? null

  const page =
    model.settings !== null
      ? 'Settings'
      : model.inboxOpen
        ? 'Inbox'
        : opensNewChat(workspace, model, selected)
          ? 'New chat'
          : undefined

  return { page, open: page === undefined ? selected : null }
}

export const viewedCoordinator = (shown: AppScope, open = pageSelection(shown).open) => {
  const {
    model,
    queries: { thread, workspace },
  } = shown

  const detail = openThread(thread, open)
  const current = open === null ? undefined : listedThread(workspace, open)

  return foreground(model) &&
    detail !== undefined &&
    !newerActivity(current, detail) &&
    !thread.waiting &&
    !coversCoordinator(model.workerPanel, model.overlaidPanel)
    ? open
    : null
}

export const viewedSideChat = (scope: AppScope) => {
  const {
    model,
    queries: { sideChat },
  } = scope

  const shown = shownSideChat(model.workerPanel)

  if (shown === null || sideChat === undefined || sideChat.waiting) {
    return null
  }

  return foreground(model) &&
    pageSelection(scope).open === shown.parent &&
    openThread(sideChat, shown.id) !== undefined
    ? shown.id
    : null
}

export const viewedPlace = (scope: AppScope, target: SendIssue['target']) => {
  const { chatGroup, chatProject } = scope.model
  const { thread, sideChat, newChat, project, group } = target

  if (newChat) {
    return (
      foreground(scope.model) &&
      pageSelection(scope).page === 'New chat' &&
      (group === undefined
        ? chatGroup === null && showsNormalDraft(scope.model)
        : chatGroup === group && chatProject === project)
    )
  }

  return sideChat === undefined
    ? viewedCoordinator(scope) === thread
    : viewedSideChat(scope) === sideChat
}

const attention = (shown: AppScope) => {
  const { workspace, thread } = shown.queries

  if (!AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const { page, open } = pageSelection(shown)
  const sidebar = liveSidebar(workspace.value, thread, open, shown.model.threadChanges)
  const { live } = sidebarLists(sidebar, shown.model.archives)
  const current = sidebar.threads.find(({ id }) => id === open)

  return {
    count: inboxCount(
      live,
      heldUnread(shown.model, thread) ? null : viewedCoordinator(shown, open),
    ),
    page: page ?? current?.title ?? openThread(thread, open)?.title,
  }
}

const appTitle = (shown: AppScope) => {
  const { count = 0, page = undefined } = attention(shown) ?? {}
  const title = page === undefined ? 'Harness' : `${page} - Harness`

  return count > 0 ? `(${count}) ${title}` : title
}

export const appHead = (shown: AppScope) => [Head.title(appTitle(shown))]

const windowAttention = (shown: AppScope) => {
  const { model } = shown
  const own = attention(shown)?.count
  const current = ownEnvironment(model)

  if (current === undefined) {
    return own
  }

  const known = isTrusted(current) ? (own ?? environmentPreview(current).attention.length) : 0

  return known + otherAttention(model).count
}

export const attentionSubscription = (shown: AppScope) => {
  const count = windowAttention(shown)

  return (
    count !== undefined &&
    Subscription.make(`attention-${count}`, Stream.make(AppMessage.ChangedAttention({ count })))
  )
}

const SyncAppBadge = Command.make(
  'app/SyncAppBadge',
  { args: { count: Schema.Natural } },
  ({ count }) =>
    ('setAppBadge' in navigator
      ? Effect.tryPromise(() =>
          count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge(),
        ).pipe(Effect.ignore)
      : Effect.void
    ).pipe(Effect.as(Component.noop)),
)

export const changedAttention = AppDef.update('ChangedAttention', ($, { count }) =>
  $.run(SyncAppBadge.make({ count })),
)
