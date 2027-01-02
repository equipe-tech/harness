import { Effect, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'
import { HtmlSubscription } from 'effect/ui/html'

import { attentionSubscription } from './app-attention.ts'
import { commandSubscription } from './app-background.ts'
import { sideParent } from './app-chat-thread.ts'
import { AppDef } from './app-definition.ts'
import { desktopUpdateSubscription } from './app-desktop-update.ts'
import { draftConnectionSubscription } from './app-draft-outbox.ts'
import { escapeMessage, focusedChat } from './app-escape.ts'
import { answeredSubscription, expiredPreview } from './app-inbox.ts'
import { lifecycleNoticeSubscription } from './app-lifecycle.ts'
import { retiredAlerts, threadStatusSubscription } from './app-notifications.ts'
import { pullRequestSubscriptions } from './app-pull-request-watch.ts'
import { selectedId, startingThread, threadListed } from './app-queries.ts'
import { roomSubscriptions } from './app-room-subscriptions.ts'
import {
  draftEchoSubscription,
  draftSaveSubscription,
  roomSaveSubscription,
} from './app-saved-drafts.ts'
import { sendSubscriptions } from './app-send-issues.ts'
import { quotaAlertSubscription, quotaObservationSubscription } from './app-settings.ts'
import type { AppScope } from './app-sheet.ts'
import { dockedCoordinator } from './app-shell.ts'
import { sideChatSubscriptions } from './app-side-chat-subscriptions.ts'
import { staleSelectionMenu } from './app-sidebar-groups.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { terminalSubscriptions } from './app-terminals.ts'
import { archiveSubscriptions, archiveUndoTarget } from './app-thread-archive.ts'
import { threadChangeSubscriptions } from './app-thread-changes.ts'
import { threadPrefetch } from './app-thread-prefetch.ts'
import { notificationChanges } from './settings/preferences.ts'
import { systemDark } from './settings/window-appearance.ts'
import { sidebarTime } from './workspace/components/Sidebar.ts'
import { shownPrompt } from './workspace/deletion-prompts.ts'
import { isRemote } from './workspace/environments.ts'
import { attentionShortcuts, coversThread } from './workspace/inbox.ts'
import { lifecycleHold } from './workspace/lifecycle-actions.ts'
import { lifecycleLineBatch, lifecycleNotice } from './workspace/lifecycle-outcome.ts'
import { shownMergePrompt } from './workspace/pull-request-state.ts'
import { repeatedClicks } from './workspace/repeated-click.ts'
import { onScreenRoom } from './workspace/room-panel.ts'
import { overlaidSidebarQuery, showsWorkspaceSidebar } from './workspace/sidebar-rail.ts'
import { ThreadHistory } from './workspace/thread-history.ts'
import { overlaidPanelQuery } from './workspace/worker-panel.ts'

const storageKeys = ({ preferencesSaved }: AppModel) =>
  Stream.suspend(() =>
    typeof window === 'undefined'
      ? Stream.empty
      : Stream.fromEventListener<StorageEvent>(window, 'storage').pipe(
          Stream.filter(({ storageArea }) => storageArea === window.localStorage),
          Stream.map(({ key }) => key),
          Stream.prepend(preferencesSaved ? [null] : []),
        ),
  )

const threadSteps = [
  { key: 'ArrowUp', step: 'Previous' },
  { key: 'ArrowDown', step: 'Next' },
] as const

const commandThread = ({ model, props, queries }: AppScope) => {
  const id = model.composing ? undefined : selectedId(queries.workspace, model, props.selected)

  return id === undefined || startingThread(queries, id) ? undefined : id
}

const lifecycleUndoNotice = ({ model, props, queries: { workspace, thread } }: AppScope) => {
  if (lifecycleHold(workspace, model, []) !== null) {
    return null
  }

  const maximized =
    model.workerPanel.maximized &&
    dockedCoordinator(workspace, thread, {
      ...model,
      selected: selectedId(workspace, model, props.selected) ?? null,
    }) !== undefined

  const footer = showsWorkspaceSidebar(model, workspace) ? lifecycleNotice(model) : null
  const lifecycle = lifecycleLineBatch(model, maximized) ?? footer

  return lifecycle?.phase === 'Results' &&
    !lifecycle.undo &&
    lifecycle.items.some(({ receipt }) => receipt !== null)
    ? lifecycle
    : null
}

const latestUndo = (scope: AppScope) => {
  const {
    model,
    queries: { workspace },
  } = scope

  const { archiveNotice } = model

  const archive =
    showsWorkspaceSidebar(model, workspace) &&
    archiveNotice?.threads.some(({ id }) => archiveUndoTarget(workspace, model.archives, id))
      ? archiveNotice
      : null

  const lifecycle = lifecycleUndoNotice(scope)

  if (lifecycle && (archive?.sequence ?? 0) <= lifecycle.archiveSequence) {
    return AppMessage.RequestedLifecycleUndo({ request: lifecycle.request })
  }

  return archive && AppMessage.RequestedArchiveUndo()
}

const undoShortcut = (scope: AppScope) => {
  const message = scope.model.settings === null ? latestUndo(scope) : null

  return message ? [{ key: 'z', mod: true, shift: false, message }] : []
}

const escapeShortcut = (scope: AppScope) => {
  const { state, thread } = focusedChat(scope)
  const message = escapeMessage(state, thread, scope.queries.workspace)

  return message === undefined
    ? []
    : [
        {
          key: 'Escape',
          whileTyping: message._tag === 'PressedEscape' || message._tag === 'DismissedLifecycle',
          message,
        },
      ]
}

const sidebarShortcut = ({ overlaidSidebar }: AppScope['model']) => ({
  key: 'b',
  mod: true,
  shift: false,
  whileTyping: true,
  message: overlaidSidebar ? AppMessage.ToggledSidebar() : AppMessage.ToggledRail(),
})

const stepsThreads = ({ model, props, queries }: AppScope) =>
  shownPrompt(model.deletions) === null &&
  model.projectSource === null &&
  shownMergePrompt({
    ...model,
    selected: selectedId(queries.workspace, model, props.selected) ?? null,
  }) === null

const canSwitchChat = ({ model, queries }: Pick<AppScope, 'model' | 'queries'>) => {
  const { sideChat } = model.workerPanel

  return (
    onScreenRoom(model) !== null ||
    (sideChat !== null &&
      !coversThread(model) &&
      sideParent({ model, queries }, sideChat.id) === sideChat.parent)
  )
}

const localOutbox = ({ model, queries }: AppScope) =>
  isRemote(model)
    ? []
    : [
        draftConnectionSubscription(model, queries),
        queries.sideChat !== undefined &&
          draftConnectionSubscription(model, {
            workspace: queries.workspace,
            thread: queries.sideChat,
          }),
      ]

const visibleEchoes = (model: AppModel, { thread, sideChat }: AppScope['queries']) => [
  thread !== undefined && draftEchoSubscription(model, thread),
  sideChat !== undefined && draftEchoSubscription(model, sideChat),
]

const windowFocus = [
  HtmlSubscription.onWindow('focus', AppMessage.ChangedWindowFocus({ focused: true })),
  HtmlSubscription.onWindow('blur', AppMessage.ChangedWindowFocus({ focused: false })),
  HtmlSubscription.onVisibility((visible) => AppMessage.ChangedVisibility({ visible })),
]

export const appSubscriptions = AppDef.subscriptions(({ model, props, queries }) =>
  model.parked
    ? [
        draftSaveSubscription(model),
        roomSaveSubscription(model.rooms),
        threadStatusSubscription(queries.workspace, model),
        ...retiredAlerts({ model, props, queries }),
        ...windowFocus,
        ...sendSubscriptions({ model, props, queries }),
        ...visibleEchoes(model, queries),
        ...queries.parkedReplies.map(
          ({ args, result }) =>
            AsyncResult.isSuccess(result) &&
            result.value.id === args.id &&
            draftEchoSubscription(model, result),
        ),
      ]
    : [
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
        commandSubscription(commandThread({ model, props, queries }), model.commandAttempt),
        ...pullRequestSubscriptions({ model, props, queries }),
        ...terminalSubscriptions({ model, props, queries }),
        ...windowFocus,
        model.pendingAttentionSaves === 0 &&
          Subscription.make(
            model.pendingPreferenceSaves === 0
              ? 'notification-preferences'
              : 'pending-notification-preferences',
            Stream.map(notificationChanges(storageKeys(model)), (notifications) =>
              AppMessage.SyncedNotifications({ notifications }),
            ),
          ),
        threadStatusSubscription(queries.workspace, model),
        ...retiredAlerts({ model, props, queries }),
        ...sendSubscriptions({ model, props, queries }),
        quotaObservationSubscription,
        quotaAlertSubscription(queries.workspace, model),
        !isRemote(model) && desktopUpdateSubscription(),
        attentionSubscription({ model, props, queries }),
        staleSelectionMenu({ model, props, queries }),
        draftSaveSubscription(model),
        roomSaveSubscription(model.rooms),
        repeatedClicks,
        ...localOutbox({ model, props, queries }),
        ...visibleEchoes(model, queries),
        ...sideChatSubscriptions({ model, props, queries }),
        ...roomSubscriptions(model, queries),
        ...archiveSubscriptions(model, queries.workspace),
        lifecycleNoticeSubscription(model),
        ...threadChangeSubscriptions({ model, props, queries }),
        answeredSubscription(model, queries.thread),
        expiredPreview(model, queries.thread),
        ...threadPrefetch(model, queries, props.selected),
        Subscription.make(
          'thread-history',
          Stream.map(Stream.unwrap(Effect.service(ThreadHistory)), (id) =>
            AppMessage.RestoredThreadFromHistory({ id }),
          ),
        ),
        HtmlSubscription.shortcuts([
          {
            key: 'k',
            mod: true,
            whileTyping: true,
            whileModal: model.palette !== null,
            message: AppMessage.ToggledPalette(),
          },
          {
            key: 'n',
            mod: true,
            whileTyping: true,
            whileModal: model.palette !== null,
            message: AppMessage.StartedChat({}),
          },
          sidebarShortcut(model),
          ...escapeShortcut({ model, props, queries }),
          ...(canSwitchChat({ model, queries })
            ? [{ key: 'F6', whileTyping: true, message: AppMessage.SwitchedChat() }]
            : []),
          ...undoShortcut({ model, props, queries }),
          ...(stepsThreads({ model, props, queries })
            ? [
                ...threadSteps.map(({ key, step }) => ({
                  key,
                  alt: true,
                  shift: false,
                  whileTyping: true,
                  message: AppMessage.SteppedThread({ step }),
                })),
                ...attentionShortcuts.map(({ key, step }) => ({
                  key,
                  alt: true,
                  shift: true,
                  whileTyping: true,
                  message: AppMessage.SteppedAttention({ step }),
                })),
              ]
            : []),
        ]),
        HtmlSubscription.onMediaQuery(systemDark, (dark) => AppMessage.ChangedSystemDark({ dark })),
        HtmlSubscription.onMediaQuery(overlaidPanelQuery, (overlaid) =>
          AppMessage.ChangedPanelOverlay({ overlaid }),
        ),
        HtmlSubscription.onMediaQuery(overlaidSidebarQuery, (overlaid) =>
          AppMessage.ChangedSidebarOverlay({ overlaid }),
        ),
        HtmlSubscription.onDocument('pointerup', ({ pointerId }) =>
          AppMessage.ReleasedPointer({ pointer: pointerId }),
        ),
        HtmlSubscription.onDocument('pointercancel', ({ pointerId }) =>
          AppMessage.CancelledPointer({ pointer: pointerId }),
        ),
      ],
)
