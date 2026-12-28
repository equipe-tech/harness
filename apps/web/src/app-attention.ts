import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { listedThread, liveSidebar, selectedId } from './app-queries.ts'
import { isComposing, openThread } from './app-sheet.ts'
import type { AppScope } from './app-sheet.ts'
import { AppMessage, foreground } from './app-state.ts'
import { heldUnread } from './app-thread-read.ts'
import { inboxCount, sidebarLists } from './workspace/sidebar-order.ts'
import { newerActivity } from './workspace/thread-read.ts'
import { coversCoordinator, shownSideChat } from './workspace/worker-panel.ts'

const pageSelection = ({ model, props, queries: { workspace } }: AppScope) => {
  const selected = selectedId(workspace, model, props.selected) ?? null

  const page =
    model.settings !== null
      ? 'Settings'
      : model.inboxOpen
        ? 'Inbox'
        : isComposing(workspace, model.composing, selected)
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

export const attentionSubscription = (shown: AppScope) => {
  const count = attention(shown)?.count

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
