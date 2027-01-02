import { Equal, Layer, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Subscription } from 'effect/ui'

import { AppDef, AppEvents } from './app-definition.ts'
import { sidebarToggle } from './app-sheet-header.ts'
import type { H, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { navigated } from './app-thread-navigation.ts'
import {
  AnnounceDesktopUpdate,
  CheckDesktopUpdate,
  InstallDesktopUpdate,
} from './desktop-updates.ts'
import { GetGitHubCli } from './queries/GetGitHubCli.ts'
import { GetProviderUsage } from './queries/GetProviderUsage.ts'
import { AnnounceSend } from './settings/announce-send.ts'
import { AnnounceThread } from './settings/announce-thread.ts'
import { PlayCompletionSound } from './settings/completion-sound.ts'
import { AppearancePage } from './settings/components/AppearancePage.ts'
import { ChatPage } from './settings/components/ChatPage.ts'
import { GitHubPage } from './settings/components/GitHubPage.ts'
import { MemoryPage } from './settings/components/MemoryPage.ts'
import { ModelsPage } from './settings/components/ModelsPage.ts'
import { NotificationsPage } from './settings/components/NotificationsPage.ts'
import { ProjectsPage } from './settings/components/ProjectsPage.ts'
import { ProvidersPage } from './settings/components/ProvidersPage.ts'
import { ServerPage } from './settings/components/ServerPage.ts'
import { settingsMenu } from './settings/components/SettingsMenu.ts'
import { TerminalPage } from './settings/components/TerminalPage.ts'
import { threadsPage } from './settings/components/ThreadsPage.ts'
import { updatesPage } from './settings/components/UpdatesPage.ts'
import { UsagePage } from './settings/components/UsagePage.ts'
import { WorktreesPage } from './settings/components/WorktreesPage.ts'
import {
  ApplyTheme,
  checkoutDefaults,
  notificationPreferences,
  SavePreferences,
  savePreferences,
  themeSettings,
} from './settings/preferences.ts'
import type { Preferences } from './settings/preferences.ts'
import {
  AnnounceQuota,
  CloseQuota,
  quotaNotices,
  QuotaPolling,
  watchQuotaAccess,
} from './settings/quota-alerts.ts'
import { RevealSetting } from './settings/reveal-setting.ts'
import type { SettingsArea } from './settings/settings-area.ts'
import { accessChanges } from './settings/system-notifications.ts'
import { windowSnapshot } from './settings/window-settings.ts'
import { isRemote } from './workspace/environments.ts'
import { leftThread } from './workspace/pull-request-state.ts'
import { shownRail } from './workspace/sidebar-rail.ts'
import { hasParent, isArchived } from './workspace/thread-summary.ts'
import { connectedWorkspace, currentWorkspace } from './workspace/workspace-connection.ts'

const changedPreferences = (preferences: Preferences) =>
  AppMessage.ChangedPreferences({ preferences })

export const settingsLayer = Layer.mergeAll(
  GetProviderUsage.layer,
  GetGitHubCli.layer,
  SavePreferences.layer,
  ApplyTheme.layer,
  PlayCompletionSound.layer,
  AnnounceThread.layer,
  AnnounceSend.layer,
  AnnounceQuota.layer,
  CloseQuota.layer,
  QuotaPolling.layer,
  CheckDesktopUpdate.layer,
  InstallDesktopUpdate.layer,
  AnnounceDesktopUpdate.layer,
)

export const openedSettings = ({ chatStart, creating }: AppModel) =>
  ({
    chatStart: creating !== null ? chatStart + 1 : chatStart,
    ...navigated,
    settings: 'Appearance',
    usageDialogOpen: false,
    settingsProject: null,
    settingsSearch: '',
    settingsTarget: null,
    panelOpen: false,
    threadOptions: false,
    rail: shownRail,
    pullRequests: leftThread,
  }) as const

export const pickedSettingsArea = (model: AppModel, area: SettingsArea) => ({
  ...(model.settings === null && openedSettings(model)),
  settings: area,
  settingsProject: null,
  settingsSearch: '',
  settingsTarget: null,
  panelOpen: false,
})

export const settingsSearchUpdates = {
  EditedSettingsSearch: AppDef.update('EditedSettingsSearch', ($, { text }) =>
    $.evolve({ settingsSearch: text }),
  ),
  PickedSetting: AppDef.update('PickedSetting', ($, { area, target }) =>
    $.evolve({
      ...pickedSettingsArea($.model, area),
      settingsTarget: { id: target, request: ($.model.settingsTarget?.request ?? 0) + 1 },
    }),
  ),
}

const ownerUpdates = {
  ChangedBackgroundImage: AppDef.update('ChangedBackgroundImage', ($, { image }) =>
    $.evolve({ backgroundImage: image }),
  ),
  ChangedPreferences: AppDef.update('ChangedPreferences', ($, { preferences }) => {
    const previous = $.model.preferences
    const editedAttention = previous.attentionOnly !== preferences.attentionOnly

    return $.evolve({
      preferences,
      pendingPreferenceSaves: (count) => count + 1,
      pendingAttentionSaves: (count) => count + Number(editedAttention),
    }).run(
      savePreferences(previous, preferences).pipe(
        Command.match({
          onSuccess: () => AppMessage.SettledPreferences({ saved: true, editedAttention }),
          onFailure: () => AppMessage.SettledPreferences({ saved: false, editedAttention }),
        }),
      ),
      ...(previous.systemNotifications && !preferences.systemNotifications
        ? [Command.interrupt(AnnounceQuota)]
        : []),
      ...(Equal.equals(themeSettings(previous), themeSettings(preferences))
        ? []
        : [ApplyTheme.make(themeSettings(preferences)).pipe(Command.asNoop)]),
    )
  }),
  SettledPreferences: AppDef.update('SettledPreferences', ($, { saved, editedAttention }) =>
    $.evolve({
      preferencesSaved: saved,
      pendingPreferenceSaves: (count) => count - 1,
      pendingAttentionSaves: (count) => count - Number(editedAttention),
    }),
  ),
  SyncedNotifications: AppDef.update('SyncedNotifications', ($, { notifications }) => {
    const { preferences, pendingPreferenceSaves, pendingAttentionSaves } = $.model

    if (pendingPreferenceSaves > 0) {
      return pendingAttentionSaves > 0 || preferences.attentionOnly === notifications.attentionOnly
        ? $.model
        : $.evolve({ preferences: { ...preferences, attentionOnly: notifications.attentionOnly } })
    }

    if (Equal.equals(notificationPreferences(preferences), notifications)) {
      return $.model
    }

    return $.evolve({ preferences: { ...preferences, ...notifications } }).run(
      ...(preferences.systemNotifications && !notifications.systemNotifications
        ? [Command.interrupt(AnnounceQuota)]
        : []),
      ...(preferences.completionSound !== 'None' && notifications.completionSound === 'None'
        ? [PlayCompletionSound.make({ sound: 'None' }).pipe(Command.asNoop)]
        : []),
    )
  }),
}

const sharedUpdate = AppDef.update(($) =>
  $.model.desktop ? $.emit(AppEvents.ReceivedWindowSettings(windowSnapshot($.model))) : $.model,
)

export const preferenceUpdates = {
  ChangedPreferences: AppDef.update('ChangedPreferences', ($, event) =>
    isRemote($.model) && $.model.desktop
      ? $.emit(event)
      : $.combine(($) => ownerUpdates.ChangedPreferences($, event), sharedUpdate),
  ),
  SyncedNotifications: AppDef.update('SyncedNotifications', ($, event) =>
    isRemote($.model) && $.model.desktop
      ? $.emit(event)
      : $.combine(($) => ownerUpdates.SyncedNotifications($, event), sharedUpdate),
  ),
  ChangedBackgroundImage: AppDef.update('ChangedBackgroundImage', ($, event) =>
    isRemote($.model) && $.model.desktop
      ? $.emit(event)
      : $.combine(($) => ownerUpdates.ChangedBackgroundImage($, event), sharedUpdate),
  ),
  SettledPreferences: AppDef.update('SettledPreferences', ($, event) =>
    $.combine(($) => ownerUpdates.SettledPreferences($, event), sharedUpdate),
  ),
  ReceivedWindowSettings: AppDef.update('ReceivedWindowSettings', ($, { _tag, ...state }) =>
    $.evolve(state),
  ),
}

export const quotaObservationSubscription = Subscription.make(
  'quota-observations',
  Stream.map(quotaNotices, AppMessage.ObservedQuota),
)

export const quotaAlertSubscription = (
  workspace: WorkspaceResult,
  { preferences, visible }: Pick<AppModel, 'preferences' | 'visible'>,
) => {
  const inApp = visible && preferences.inAppNotifications
  const system = preferences.systemNotifications

  if (!(inApp || system) || connectedWorkspace(workspace) === undefined) {
    return Subscription.make('quota-alerts-off', watchQuotaAccess(false))
  }

  return Subscription.make(
    inApp ? `quota-alerts-app-${system}` : 'quota-alerts',
    watchQuotaAccess(inApp, system ? accessChanges : undefined),
  )
}

const localSettings: ReadonlyArray<SettingsArea> = [
  'Terminal',
  'Providers',
  'Models',
  'Threads',
  'Memory',
  'Projects',
  'Worktrees',
  'Git & GitHub',
  'Server',
]

export const hiddenSettings = (model: AppModel): ReadonlyArray<SettingsArea> => [
  ...(model.desktopUpdate === null ? (['Updates'] as const) : []),
  ...(isRemote(model) ? localSettings : []),
]

export const appSettingsMenu = (
  h: H,
  area: SettingsArea,
  workspace: WorkspaceResult,
  state: AppModel,
) =>
  settingsMenu(
    h,
    {
      area,
      search: state.settingsSearch,
      panelOpen: state.panelOpen,
      hidden: hiddenSettings(state),
      preview: AsyncResult.isSuccess(workspace) && workspace.value.preview,
    },
    {
      closed: AppMessage.ClosedSettings(),
      picked: (picked) => AppMessage.PickedSettingsArea({ area: picked }),
      searched: (text) => AppMessage.EditedSettingsSearch({ text }),
      found: ({ area, target }) => AppMessage.PickedSetting({ area, target }),
      closedSidebar: AppMessage.ClosedSidebar(),
    },
  )

export const appUsage = (h: H, state: AppModel, surface: typeof UsagePage.props.Type.surface) =>
  UsagePage(h, {
    props: {
      now: state.sidebarNow,
      surface,
      view: state.usageView,
      sidebarVisible:
        !(state.overlaidPanel && state.workerPanel.open) &&
        (state.overlaidSidebar ? state.panelOpen : !state.rail.collapsed),
      preferences: state.preferences.usage,
      saved: state.preferencesSaved,
    },
    onEmit: {
      RequestedDialog: ({ open }) => AppMessage.ChangedUsageDialog({ open }),
      RequestedView: ({ view }) => AppMessage.PickedUsageView({ view }),
      RequestedUsage: ({ usage }) => changedPreferences({ ...state.preferences, usage }),
    },
  })

const archivedThreads = (workspace: WorkspaceResult) =>
  AsyncResult.isSuccess(workspace)
    ? workspace.value.threads
        .filter((thread) => isArchived(thread) && !hasParent(thread))
        .toSorted((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0))
    : []

const memoryPage = (h: H, workspace: WorkspaceResult) => {
  const snapshot = AsyncResult.isSuccess(workspace) ? workspace.value : undefined

  return MemoryPage(h, {
    props: {
      live: connectedWorkspace(workspace) !== undefined,
      threads:
        snapshot?.threads.filter(
          (thread) => !isArchived(thread) && !hasParent(thread) && !thread.starting,
        ) ?? [],
    },
  })
}

const workspacePage = (
  h: H,
  area: 'Projects' | 'Threads' | 'Worktrees' | 'Usage' | 'Server' | 'Updates',
  workspace: WorkspaceResult,
  state: AppModel,
  live: boolean,
) => {
  switch (area) {
    case 'Projects':
      return ProjectsPage(h, {
        props: {
          live: currentWorkspace(workspace) !== undefined,
          project: state.settingsProject,
        },
        onEmit: { OpenedProject: ({ project }) => AppMessage.PickedSettingsProject({ project }) },
      })
    case 'Worktrees':
      return WorktreesPage(h, {
        props: {
          live: currentWorkspace(workspace) !== undefined,
          defaults: checkoutDefaults(state.preferences),
        },
        onEmit: {
          RequestedDefaults: ({ defaults }) =>
            changedPreferences({
              ...state.preferences,
              startInNewWorktree: defaults.newWorktree,
              startFromRemote: defaults.fromRemote,
            }),
        },
      })
    case 'Usage':
      return appUsage(h, state, 'Settings')
    case 'Server':
      return ServerPage(h, {
        props: {
          live: currentWorkspace(workspace) !== undefined,
          nativeControls: navigator.userAgent.includes('HarnessServiceControls'),
        },
      })
    case 'Updates':
      return updatesPage(h, state.desktopUpdate, (action) =>
        AppMessage.RequestedDesktopUpdate({ action }),
      )
    case 'Threads':
      return threadsPage(
        h,
        {
          threads: archivedThreads(workspace),
          archives: state.archives,
          now: state.sidebarNow,
          live,
        },
        {
          unarchived: (id) => AppMessage.RequestedUnarchive({ id }),
          deleted: (id) => AppMessage.RequestedDelete({ id }),
        },
      )
  }
}

const settingsPage = (h: H, area: SettingsArea, workspace: WorkspaceResult, state: AppModel) => {
  const live = AsyncResult.isSuccess(workspace) && !workspace.value.preview

  switch (area) {
    case 'Appearance':
      return AppearancePage(h, {
        props: { preferences: state.preferences, image: state.backgroundImage },
        onEmit: {
          RequestedPreferences: ({ preferences }) => changedPreferences(preferences),
          ChangedImage: ({ image }) => AppMessage.ChangedBackgroundImage({ image }),
        },
      })
    case 'Notifications':
      return NotificationsPage(h, {
        props: { preferences: state.preferences },
        onEmit: { RequestedPreferences: ({ preferences }) => changedPreferences(preferences) },
      })
    case 'Chat':
      return ChatPage(h, {
        props: { preferences: state.preferences },
        onEmit: { RequestedPreferences: ({ preferences }) => changedPreferences(preferences) },
      })
    case 'Terminal':
      return TerminalPage(h, {
        props: { terminal: state.preferences.terminal },
        onEmit: {
          RequestedTerminal: ({ terminal }) =>
            changedPreferences({ ...state.preferences, terminal }),
        },
      })
    case 'Providers':
      return ProvidersPage(h, {
        props: {
          now: state.sidebarNow,
          live,
        },
      })
    case 'Models':
      return ModelsPage(h, {
        props: { live, preferences: state.preferences },
        onEmit: { RequestedPreferences: ({ preferences }) => changedPreferences(preferences) },
      })
    case 'Memory':
      return memoryPage(h, workspace)
    case 'Git & GitHub':
      return GitHubPage(h, {
        props: { live },
      })
    default:
      return workspacePage(h, area, workspace, state, live)
  }
}

export const settingsSheet = (
  h: H,
  area: SettingsArea,
  workspace: WorkspaceResult,
  state: AppModel,
) =>
  h.main.class('sheet settings-sheet').children(
    h.header
      .class('sheet-header settings-header')
      .children(
        sidebarToggle(h, state, 'Toggle settings menu'),
        h.span.class('desktop-settings-label').children('Settings'),
      ),
    !state.preferencesSaved &&
      h.div
        .class('settings-notice settings-save-notice')
        .attr('role', 'alert')
        .children(
          h.div
            .class('settings-row-text')
            .children(
              h.span
                .class('settings-row-title settings-strong')
                .children('Your settings were not saved'),
              h.span
                .class('settings-row-detail')
                .children('This browser could not store them. They reset when you reload.'),
            ),
        ),
    settingsPage(h, area, workspace, state),
    state.settingsTarget !== null &&
      h.span
        .key(`setting-${state.settingsTarget.request}`)
        .attr('hidden', '')
        .onMount(RevealSetting({ target: state.settingsTarget.id })),
  )
