import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'
import { HtmlSubscription } from 'effect/ui/html'

import { attentionSubscription } from './app-attention.ts'
import { AppDef } from './app-definition.ts'
import { threadListed } from './app-queries.ts'
import { draftSaveSubscription } from './app-saved-drafts.ts'
import { threadStatusSubscription } from './app-settings.ts'
import { AppMessage } from './app-state.ts'
import { archiveNoticeSubscription } from './app-thread-archive.ts'
import { sidebarTime } from './workspace/components/Sidebar.ts'
import { ThreadHistory } from './workspace/thread-history.ts'
import { overlaidPanelQuery } from './workspace/worker-panel.ts'

const threadSteps = [
  { key: 'ArrowUp', step: 'Previous' },
  { key: 'ArrowDown', step: 'Next' },
] as const

export const appSubscriptions = AppDef.subscriptions(({ model, props, queries }) => [
  AsyncResult.isSuccess(queries.workspace) &&
    Subscription.make(
      'sidebar-clock',
      Stream.map(sidebarTime, (now) => AppMessage.UpdatedSidebarTime({ now })),
    ),
  model.created !== null &&
    threadListed(queries.workspace, model.created) &&
    Subscription.make(
      `listed-${model.created}`,
      Stream.make(AppMessage.ListedCreatedThread({ id: model.created })),
    ),
  threadStatusSubscription(queries.workspace),
  attentionSubscription({ model, props, queries }),
  draftSaveSubscription(model),
  archiveNoticeSubscription(model),
  Subscription.make(
    'thread-history',
    Stream.map(Stream.unwrap(Effect.service(ThreadHistory)), (id) =>
      AppMessage.RestoredThreadFromHistory({ id }),
    ),
  ),
  HtmlSubscription.shortcuts([
    { key: 'k', mod: true, whileTyping: true, message: AppMessage.ToggledSearch() },
    { key: 'n', mod: true, whileTyping: true, message: AppMessage.StartedChat({}) },
    ...(model.search !== null || model.panelOpen
      ? [{ key: 'Escape', whileTyping: true, message: AppMessage.PressedEscape() }]
      : []),
    ...(model.archiveNotice !== null && model.settings === null
      ? [{ key: 'z', mod: true, shift: false, message: AppMessage.RequestedArchiveUndo() }]
      : []),
    ...(model.deletion === null && model.projectSource === null
      ? threadSteps.map(({ key, step }) => ({
          key,
          alt: true,
          shift: false,
          whileTyping: true,
          message: AppMessage.SteppedThread({ step }),
        }))
      : []),
  ]),
  HtmlSubscription.onMediaQuery(overlaidPanelQuery, (overlaid) =>
    AppMessage.ChangedPanelOverlay({ overlaid }),
  ),
  HtmlSubscription.onDocument('pointerup', ({ pointerId }) =>
    AppMessage.ReleasedPointer({ pointer: pointerId }),
  ),
  HtmlSubscription.onDocument('pointercancel', ({ pointerId }) =>
    AppMessage.CancelledPointer({ pointer: pointerId }),
  ),
])
