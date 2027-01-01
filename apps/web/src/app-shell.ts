import type { Scope } from 'effect'
import type { HttpClient } from 'effect/http'
import { AsyncResult } from 'effect/reactivity'

import { resizer } from '#components/Resizer'

import { activityNow, workerActions } from './app-activity.ts'
import type { MentionSources } from './app-commands.ts'
import { environmentSections } from './app-environment.ts'
import type { PageQueries } from './app-pull-request-page-view.ts'
import { pullRequestTabs } from './app-pull-request-view.ts'
import { isComposing, openThread, usesGlass } from './app-sheet.ts'
import type { H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { sideChatsView } from './app-side-chat-view.ts'
import { AppMessage, commandListFor } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { terminalTab } from './app-terminals.ts'
import { canAcknowledge } from './app-thread-read.ts'
import { paintBackdrop } from './settings/components/Backdrop.ts'
import { nativeGlass } from './settings/window-appearance.ts'
import { environmentBanner } from './workspace/components/EnvironmentNotice.ts'
import { memberRoom } from './workspace/components/RoomOpener.ts'
import { memberTabs, workerPanel } from './workspace/components/Workers.ts'
import { isDisconnected, isRemote } from './workspace/environments.ts'
import { coversThread } from './workspace/inbox.ts'
import type { TerminalInput } from './workspace/services/TerminalInput.ts'
import type { TerminalWatch } from './workspace/services/TerminalWatch.ts'
import type { TimelinePositions } from './workspace/services/TimelinePositions.ts'
import type { WorkspaceClient } from './workspace/services/WorkspaceClient.ts'
import { railLimits } from './workspace/sidebar-rail.ts'
import type { SidebarRail } from './workspace/sidebar-rail.ts'
import {
  coversCoordinator,
  dockedPreview,
  workerProfilesOf,
  workersOf,
} from './workspace/worker-panel.ts'

const showingNewChat = (workspace: WorkspaceResult, state: AppModel, maximized: boolean) =>
  !maximized &&
  !state.inboxOpen &&
  state.settings === null &&
  isComposing(workspace, state.composing, state.selected)

export const windowWallpaper = (
  h: H,
  workspace: WorkspaceResult,
  state: AppModel,
  maximized: boolean,
) =>
  state.backgroundImage !== null &&
  !nativeGlass() &&
  usesGlass(state) &&
  !showingNewChat(workspace, state, maximized) &&
  h.div
    .class('window-wallpaper')
    .attr('aria-hidden', 'true')
    .onMount(
      paintBackdrop({ ...state.preferences.background, effect: 'None' }, state.backgroundImage),
    )

export const shellClass = (docked: boolean, { workerPanel, rail }: AppModel) => [
  'shell',
  rail.collapsed && 'shell-rail-collapsed',
  rail.animated && 'shell-rail-animated',
  docked && 'shell-workers',
  docked && workerPanel.maximized && 'shell-workers-maximized',
  (workerPanel.resize !== null || rail.resize !== null) && 'shell-resizing',
]

export const railResizer = (h: H, rail: SidebarRail) =>
  resizer(
    h,
    {
      label: 'Resize the workspace sidebar',
      placement: 'rail-resizer',
      width: rail.width,
      ...railLimits,
      resizing: rail.resize !== null,
      grows: 'ArrowRight',
    },
    {
      started: (x, pointer) => AppMessage.StartedRailResize({ x, pointer }),
      moved: (x, pointer) => AppMessage.MovedRailResize({ x, pointer }),
      cancelled: AppMessage.CancelledRailResize(),
      nudged: (steps) => AppMessage.NudgedRailWidth({ steps }),
    },
  )

export const sidebarScrim = (h: H) =>
  h.button
    .class('sidebar-scrim')
    .attrs({ type: 'button', tabindex: '-1', 'aria-label': 'Dismiss sidebar' })
    .on('click', AppMessage.ClosedSidebar())

type DockServices =
  | HttpClient.HttpClient
  | Scope.Scope
  | TerminalInput
  | TerminalWatch
  | TimelinePositions
  | WorkspaceClient

type Coordinator = NonNullable<ReturnType<typeof openThread>>

const dockViews = (
  h: H,
  workspace: Extract<WorkspaceResult, { _tag: 'Success' }>,
  thread: ThreadResult,
  sideChat: ThreadResult,
  coordinator: Coordinator,
  state: AppModel,
  pullRequest: PageQueries,
  sources: MentionSources,
) => ({
  list: commandListFor(state, coordinator.id),
  workers: workersOf(workspace.value, coordinator),
  panel: state.workerPanel,
  preview: dockedPreview(state.workerPanel, coordinator.pendingQuestion),
  pullRequest: pullRequestTabs(h, workspace, coordinator, state, pullRequest),
  terminal: terminalTab(h, workspace, coordinator, state),
  sideChats: sideChatsView(h, { workspace, thread, sideChat }, coordinator, state, sources),
})

export const roomTabs = (room: typeof AppMessage.Type, ...views: Parameters<typeof dockViews>) =>
  memberTabs<typeof AppMessage.Type, DockServices>(
    views[0],
    { ...dockViews(...views), room },
    workerActions,
  )

export const dockedCoordinator = (
  workspace: WorkspaceResult,
  thread: ThreadResult,
  state: AppModel,
) =>
  state.workerPanel.open && !coversThread(state) && AsyncResult.isSuccess(workspace)
    ? openThread(thread, state.selected)
    : undefined

export const workerDock = (
  h: H,
  workspace: WorkspaceResult,
  thread: ThreadResult,
  worker: ThreadResult,
  sideChat: ThreadResult,
  state: AppModel,
  pullRequest: PageQueries,
  sources: MentionSources,
) => {
  const coordinator = dockedCoordinator(workspace, thread, state)

  if (coordinator === undefined || !AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const summary = workspace.value.threads.find(({ id }) => id === coordinator.id)
  const room = memberRoom(workspace.value.rooms, summary, state)
  const outdated = isDisconnected(state)

  return workerPanel<typeof AppMessage.Type, DockServices>(
    h,
    {
      id: coordinator.id,
      ...dockViews(h, workspace, thread, sideChat, coordinator, state, pullRequest, sources),
      room: room?.on ? AppMessage.OpenedRoom({ ...room.target, from: 'Thread' }) : undefined,
      profiles: workerProfilesOf(coordinator),
      now: activityNow(state),
      outdated,
      notice: coversCoordinator(state.workerPanel, state.overlaidPanel)
        ? environmentBanner(h, state)
        : undefined,
      workspace,
      detail: worker,
      markRead: canAcknowledge(state, workspace, worker) && !outdated,
      keepsCommands: isRemote(state),
      workDisplay: state.preferences.workDisplay,
      environment: environmentSections(h, workspace, coordinator, state),
    },
    workerActions,
  )
}
