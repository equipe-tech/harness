import type { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command, Component, Subscription } from 'effect/ui'

import { icon } from '#components/Icon'

import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { navigated } from './app-thread-navigation.ts'
import { GetProviderUsage } from './queries/GetProviderUsage.ts'
import { AppearancePage } from './settings/components/AppearancePage.ts'
import { composerPage } from './settings/components/ComposerPage.ts'
import { ConnectionsPage } from './settings/components/ConnectionsPage.ts'
import { DefaultModelsPage } from './settings/components/DefaultModelsPage.ts'
import { NotificationsPage } from './settings/components/NotificationsPage.ts'
import { ProjectsPage } from './settings/components/ProjectsPage.ts'
import { ProvidersPage } from './settings/components/ProvidersPage.ts'
import { ServerPage } from './settings/components/ServerPage.ts'
import { settingsMenu } from './settings/components/SettingsMenu.ts'
import { threadsPage } from './settings/components/ThreadsPage.ts'
import { UsagePage } from './settings/components/UsagePage.ts'
import { ApplyTheme, SavePreferences } from './settings/preferences.ts'
import type { Preferences } from './settings/preferences.ts'
import { quotaNotificationClicks } from './settings/quota-alerts.ts'
import type { SettingsArea } from './settings/settings-area.ts'
import {
  AnnounceThread,
  observedThreads,
  observedThreadsKey,
  threadAlerts,
} from './settings/thread-alerts.ts'
import type { ObservedThread } from './settings/thread-alerts.ts'
import type { WatchedWorkspace } from './workspace/services/WorkspaceClient.ts'
import { shownRail } from './workspace/sidebar-rail.ts'
import { isArchived, isWorker } from './workspace/thread-summary.ts'

type WorkspaceResult = AsyncResult.AsyncResult<typeof WatchedWorkspace.Type, WorkspaceError>

const changedPreferences = (preferences: Preferences) =>
  AppMessage.ChangedPreferences({ preferences })

export const settingsLayer = Layer.mergeAll(
  GetProviderUsage.layer,
  SavePreferences.layer,
  ApplyTheme.layer,
  AnnounceThread.layer,
)

export const openedSettings = ({ chatStart, creating }: AppModel) =>
  ({
    chatStart: creating !== null ? chatStart + 1 : chatStart,
    ...navigated,
    settings: 'Appearance',
    settingsProject: null,
    search: null,
    panelOpen: false,
    threadOptions: false,
    rail: shownRail,
  }) as const

export const savedPreferences = (previous: Preferences, next: Preferences) => [
  SavePreferences.make(next).pipe(
    Command.match({
      onSuccess: () => AppMessage.SettledPreferences({ saved: true }),
      onFailure: () => AppMessage.SettledPreferences({ saved: false }),
    }),
  ),
  ...(next.theme === previous.theme && next.colors === previous.colors
    ? []
    : [ApplyTheme.make({ theme: next.theme, colors: next.colors }).pipe(Command.asNoop)]),
]

export const alertCommands = (
  { threadStatuses, preferences }: AppModel,
  threads: ReadonlyArray<ObservedThread>,
  preview: boolean,
) =>
  threadAlerts(threads, threadStatuses, preview, preferences).map((alert) =>
    AnnounceThread.make({
      ...alert,
      notify: preferences.systemNotifications,
      sound: preferences.completionSound,
    }).pipe(Command.map((id) => (id === null ? Component.noop : AppMessage.PickedThread({ id })))),
  )

export const quotaAlertSubscription = (workspace: WorkspaceResult, preferences: Preferences) =>
  preferences.systemNotifications &&
  AsyncResult.isSuccess(workspace) &&
  !workspace.value.preview &&
  Subscription.make(
    'quota-alerts',
    Stream.map(quotaNotificationClicks, () => AppMessage.PickedSettingsArea({ area: 'Usage' })),
  )

export const threadStatusSubscription = (workspace: WorkspaceResult) => {
  if (!AsyncResult.isSuccess(workspace)) {
    return false
  }

  const { preview } = workspace.value
  const threads = observedThreads(workspace.value)

  return Subscription.make(
    `${observedThreadsKey(threads)}-${preview}`,
    Stream.make(AppMessage.ObservedThreads({ threads, preview })),
  )
}

export const appSettingsMenu = (h: H, area: SettingsArea, state: AppModel) =>
  settingsMenu(h, area, state.panelOpen, {
    closed: AppMessage.ClosedSettings(),
    picked: (picked) => AppMessage.PickedSettingsArea({ area: picked }),
    closedSidebar: AppMessage.ClosedSidebar(),
  })

export const appUsage = (h: H, state: AppModel, footer: boolean) =>
  UsagePage(h, {
    props: {
      now: state.sidebarNow,
      footer,
      sidebarVisible:
        !(state.overlaidPanel && state.workerPanel.open) &&
        (state.overlaidSidebar ? state.panelOpen : !state.rail.collapsed),
      preferences: state.preferences.usage,
      saved: state.preferencesSaved,
    },
    onEmit: { RequestedUsage: ({ usage }) => changedPreferences({ ...state.preferences, usage }) },
  })

const archivedThreads = (workspace: WorkspaceResult) =>
  AsyncResult.isSuccess(workspace)
    ? workspace.value.threads
        .filter((thread) => isArchived(thread) && !isWorker(thread))
        .toSorted((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0))
    : []

const serverPage = (h: H, workspace: WorkspaceResult) =>
  ServerPage(h, {
    props: {
      live:
        AsyncResult.isSuccess(workspace) &&
        !workspace.value.preview &&
        !workspace.waiting &&
        !workspace.value.reconnecting,
      nativeControls: navigator.userAgent.includes('HarnessServiceControls'),
    },
  })

const workspacePage = (
  h: H,
  area: 'Projects' | 'Threads' | 'Usage' | 'Server',
  workspace: WorkspaceResult,
  state: AppModel,
  live: boolean,
) => {
  switch (area) {
    case 'Projects':
      return ProjectsPage(h, {
        props: { live, project: state.settingsProject },
        onEmit: { OpenedProject: ({ project }) => AppMessage.PickedSettingsProject({ project }) },
      })
    case 'Usage':
      return appUsage(h, state, false)
    case 'Server':
      return serverPage(h, workspace)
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
    case 'Composer':
      return composerPage(h, state.preferences, (composer) =>
        changedPreferences({ ...state.preferences, ...composer }),
      )
    case 'Providers':
      return ProvidersPage(h, {
        props: {
          now: state.sidebarNow,
          live,
        },
      })
    case 'Default models':
      return DefaultModelsPage(h, {
        props: { preferences: state.preferences },
        onEmit: { RequestedPreferences: ({ preferences }) => changedPreferences(preferences) },
      })
    case 'Connections':
      return ConnectionsPage(h, {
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
    h.header.class('sheet-header settings-header').children(
      h.button
        .class('toggle-sidebar')
        .attrs({
          type: 'button',
          'aria-label': 'Toggle settings menu',
          'aria-controls': 'workspace-sidebar',
          'aria-expanded': `${state.panelOpen}`,
        })
        .on('click', AppMessage.ToggledSidebar())
        .children(icon(h, 'panel')),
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
  )
