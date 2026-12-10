import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Schema, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Head, Subscription } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { selectedId } from './app-queries.ts'
import { isComposing, openThread } from './app-sheet.ts'
import type { ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { attentionCount } from './workspace/thread-summary.ts'
import { coversCoordinator } from './workspace/worker-panel.ts'

type Shown = {
  readonly model: AppModel
  readonly props: { readonly selected: ThreadId | null }
  readonly queries: { readonly workspace: WorkspaceResult; readonly thread: ThreadResult }
}

const visibleThread = (model: AppModel, thread: ThreadResult, open: ThreadId | null) =>
  openThread(thread, open) !== undefined &&
  coversCoordinator(model.workerPanel, model.overlaidPanel)
    ? null
    : open

const attention = ({ model, props, queries: { workspace, thread } }: Shown) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const selected = selectedId(workspace, model, props.selected) ?? null

  const page =
    model.settings !== null
      ? 'Settings'
      : isComposing(workspace, model.composing, selected)
        ? 'New chat'
        : undefined

  const open = page === undefined ? selected : null
  const { threads } = workspace.value

  return {
    count: attentionCount(threads, visibleThread(model, thread, open)),
    page: page ?? threads.find(({ id }) => id === open)?.title ?? openThread(thread, open)?.title,
  }
}

const appTitle = (shown: Shown) => {
  const { count = 0, page = undefined } = attention(shown) ?? {}
  const title = page === undefined ? 'Harness' : `${page} - Harness`

  return count > 0 ? `(${count}) ${title}` : title
}

export const appHead = (shown: Shown) => [Head.title(appTitle(shown))]

export const attentionSubscription = (shown: Shown) => {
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
