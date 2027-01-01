import type { ThreadId } from '@harness/contracts/ids'
import type { RoomSummary } from '@harness/contracts/room'
import type { PlacementSide } from '@harness/contracts/thread-placement'
import type { NewChat, ThreadAlertPreview, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { MentionSources } from './app-commands.ts'
import { inboxSheet, noTriage, triage } from './app-inbox-view.ts'
import { liveSidebar, triageQueue } from './app-queries.ts'
import { appSettingsMenu, appUsage, settingsSheet } from './app-settings.ts'
import { opensNewChat, sheet } from './app-sheet.ts'
import type { H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { groupingAvailable } from './app-sidebar-groups.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { Queries } from './app-thread-navigation.ts'
import { updatePill } from './desktop-update-status.ts'
import type { ProjectSource } from './projects/project-sources.ts'
import {
  environmentSections,
  environmentSidebar,
} from './workspace/components/EnvironmentSections.ts'
import { GitHubCliAlert } from './workspace/components/GitHubCliAlert.ts'
import { lifecycleFooter, lifecycleLine } from './workspace/components/LifecycleLine.ts'
import { sidebar } from './workspace/components/Sidebar.ts'
import type { SidebarDrop } from './workspace/components/SidebarDrag.ts'
import { sidebarGroups } from './workspace/components/SidebarGroups.ts'
import { UpdatePill } from './workspace/components/UpdatePill.ts'
import { isDisconnected, isRemote } from './workspace/environments.ts'
import { lifecycleHold } from './workspace/lifecycle-actions.ts'
import type { LifecycleAction } from './workspace/lifecycle-actions.ts'
import type { PartialThread } from './workspace/services/thread-frames.ts'
import { sideStatuses } from './workspace/side-chats.ts'
import type { GroupAction } from './workspace/sidebar-groups.ts'
import { sidebarSelected } from './workspace/sidebar-order.ts'
import type { SidebarShelf, SidebarView } from './workspace/sidebar-views.ts'
import type { ThreadAction, ThreadSubmenu } from './workspace/thread-organization.ts'

type Message = typeof AppMessage.Type

type RemoteLimits = {
  readonly pickedProjectSource: false | ((source: ProjectSource) => Message)
  readonly preparedRepository?: Message
  readonly openedServerSettings: false | Message
  readonly startedProjectRename: false | ((project: string, name: string) => Message)
  readonly openedProjectSettings: false | ((project: string) => Message)
  readonly deletedThread: false | ((id: ThreadId) => Message)
  readonly revealsFolders?: false
  readonly changesRooms?: false
}

const sidebarActions = (preview: boolean) => ({
  openedRoom: (room: RoomSummary) => AppMessage.OpenedRoom({ ...room, from: 'Group' }),
  pickedThread: (id: ThreadId) => AppMessage.PickedThread({ id }),
  hoveredThread: (id: ThreadId | null) => AppMessage.HoveredThread({ id }),
  switchedView: (view: SidebarView) => AppMessage.SwitchedView({ view }),
  changedViewMenu: (open: boolean) => AppMessage.ChangedViewMenu({ open }),
  toggledShelf: (shelf: SidebarShelf) => AppMessage.ToggledShelf({ shelf }),
  showedMoreCompleted: AppMessage.ShowedMoreCompleted(),
  openedInbox: AppMessage.OpenedInbox(),
  closedInbox: AppMessage.ClosedInbox(),
  toggledProject: (project: string) => AppMessage.ToggledProject({ project }),
  toggledPalette: AppMessage.ToggledPalette(),
  closedSidebar: AppMessage.ClosedSidebar(),
  startedChat: !preview && AppMessage.StartedChat({}),
  archivedThread: !preview && ((id: ThreadId) => AppMessage.RequestedArchive({ id })),
  unarchivedThread: !preview && ((id: ThreadId) => AppMessage.RequestedUnarchive({ id })),
  requestedArchiveUndo: AppMessage.RequestedArchiveUndo(),
  openedSettings: AppMessage.OpenedSettings(),
  openedServerSettings: AppMessage.OpenedServerSettings(),
  changedProjectMenu: (open: boolean) => AppMessage.ChangedProjectMenu({ open }),
  pickedProjectSource:
    !preview && ((source: ProjectSource) => AppMessage.PickedProjectSource({ source })),
  startedProjectChat: !preview && ((project: string) => AppMessage.StartedChat({ project })),
  changedProjectOptions: (project: string, open: boolean, context: boolean) =>
    AppMessage.ChangedProjectOptions({ project, open, context }),
  startedProjectRename:
    !preview &&
    ((project: string, name: string) => AppMessage.StartedProjectRename({ project, name })),
  openedProjectSettings: (project: string) => AppMessage.OpenedProjectSettings({ project }),
  editedProjectName: (name: string) => AppMessage.EditedProjectName({ name }),
  submittedProjectName: AppMessage.SubmittedProjectName(),
  cancelledProjectRename: AppMessage.CancelledProjectRename(),
  deletedThread: !preview && ((id: ThreadId) => AppMessage.RequestedDelete({ id })),
  changedThreadMenu:
    !preview &&
    ((id: ThreadId, open: boolean, context: boolean) =>
      AppMessage.ChangedThreadMenu({ id, open, context })),
  changedThreadSubmenu: (id: ThreadId, submenu: ThreadSubmenu, open: boolean) =>
    AppMessage.ChangedThreadSubmenu({ id, submenu, open }),
  pickedThreadAction: (id: ThreadId, action: ThreadAction) =>
    AppMessage.PickedThreadAction({ id, action }),
  editedThreadTitle: (title: string) => AppMessage.EditedThreadTitle({ title }),
  submittedThreadTitle: AppMessage.SubmittedThreadTitle(),
  cancelledThreadRename: AppMessage.CancelledThreadRename(),
})

const previewActions = sidebarActions(true)

const liveActions = {
  ...sidebarActions(false),
  requestedLifecycle: (id: ThreadId, action: LifecycleAction) =>
    AppMessage.RequestedLifecycle({ ids: [id], action }),
  pickSelection: (id: ThreadId, mode: 'Toggle' | 'Range') =>
    AppMessage.PickedSelection({ id, mode }),
  groupAction: (id: ThreadId, action: 'Move' | 'Remove') =>
    AppMessage.PickedRowGroup({ id, action }),
  changedGroupMenu: (key: string, open: boolean, context: boolean) =>
    AppMessage.ChangedGroupMenu({ key, open, context }),
  pickedGroupAction: (
    project: string,
    group: string,
    action: GroupAction,
    ids: ReadonlyArray<ThreadId>,
  ) => AppMessage.PickedGroupAction({ project, group, action, ids }),
  droppedThreads: (drop: SidebarDrop) => AppMessage.DroppedThreads(drop),
  movedThread: (id: ThreadId, side: PlacementSide) => AppMessage.MovedThread({ id, side }),
}

const availableActions = (live: Omit<typeof liveActions, keyof RemoteLimits> & RemoteLimits) => {
  const held = { ...live, groupingDisabled: true }
  const { droppedThreads: _, ...saving } = held

  return { live, held, saving }
}

const localActions = availableActions(liveActions)

const remoteActions = availableActions({
  ...liveActions,
  pickedProjectSource: false,
  preparedRepository: AppMessage.ChangedProjectMenu({ open: true }),
  openedServerSettings: false,
  startedProjectRename: false,
  openedProjectSettings: false,
  deletedThread: false,
  revealsFolders: false,
  changesRooms: false,
})

const disconnectedActions = {
  ...previewActions,
  startedChat: liveActions.startedChat,
  startedProjectChat: liveActions.startedProjectChat,
  openedServerSettings: false as const,
  openedProjectSettings: false as const,
  changesRooms: false as const,
}

const groupActions = (workspace: WorkspaceResult, state: AppModel) => {
  if (isDisconnected(state)) {
    return disconnectedActions
  }

  const actions = isRemote(state) ? remoteActions : localActions

  if (state.groupPending) {
    return actions.saving
  }

  return groupingAvailable(workspace, state) ? actions.live : actions.held
}

type Projects = AsyncResult.AsyncResult<NewChat, WorkspaceError>

type Previews = AsyncResult.AsyncResult<ReadonlyArray<ThreadAlertPreview>, WorkspaceError>

const settingsArea = (workspace: WorkspaceResult, state: AppModel) =>
  AsyncResult.isSuccess(workspace) ? state.settings : null

const updateIndicators = (h: H, state: AppModel) => [
  !isRemote(state) &&
    GitHubCliAlert(h, {
      props: {},
      onEmit: {
        RequestedSettings: () => AppMessage.PickedSettingsArea({ area: 'Git & GitHub' }),
      },
    }),
  desktopUpdateIndicator(h, state),
]

const desktopUpdateIndicator = (h: H, { desktopUpdate }: AppModel) =>
  desktopUpdate !== null &&
  updatePill(desktopUpdate) !== null &&
  UpdatePill(h, {
    props: { update: desktopUpdate },
    onEmit: { Requested: ({ action }) => AppMessage.RequestedDesktopUpdate({ action }) },
  })

export const navigation = (
  h: H,
  {
    workspace,
    thread,
    projects,
    previews = AsyncResult.initial(),
  }: Queries & { readonly projects: Projects; readonly previews?: Previews },
  state: AppModel,
) => {
  const settings = settingsArea(workspace, state)

  if (settings !== null) {
    return appSettingsMenu(h, settings, workspace, state)
  }

  const composing = opensNewChat(workspace, state, state.selected)

  if (!AsyncResult.isSuccess(workspace)) {
    return (
      environmentSidebar(h, state, composing) ?? h.div.class('sidebar').attr('aria-hidden', 'true')
    )
  }

  const shown = liveSidebar(workspace.value, thread, state.selected, state.threadChanges)

  return sidebar(
    h,
    shown,
    {
      ...state,
      roomOrigin: state.rooms.origin?.from === 'Group' ? state.rooms.origin.key : null,
      lifecycleHold: (id) => lifecycleHold(workspace, state, [id]),
      outdated: isDisconnected(state),
      reconnecting: workspace.value.reconnecting === true,
      previews: AsyncResult.getOrElse(previews, () => []),
      sideStatuses: sideStatuses(workspace.value.threads),
      selected: sidebarSelected(state, workspace.value.preview),
      noProjects: AsyncResult.isSuccess(projects) && projects.value.projects.length === 0,
    },
    workspace.value.preview ? previewActions : groupActions(workspace, state),
    appUsage(h, state, state.usageDialogOpen ? 'Dialog' : 'Summary'),
    updateIndicators(h, state),
    {
      ...sidebarGroups(h, state, shown),
      notice: lifecycleFooter(h, workspace, state),
      environments: environmentSections(h, state, composing),
    },
  )
}

type RecentThread = AsyncResult.AsyncResult<typeof PartialThread.Type | null>

const displayedThread = (
  { workspace, thread }: Queries,
  recent: RecentThread,
  selected: ThreadId | null,
): ThreadResult =>
  AsyncResult.isInitial(thread) &&
  AsyncResult.isSuccess(workspace) &&
  !workspace.value.preview &&
  AsyncResult.isSuccess(recent) &&
  recent.value?.id === selected
    ? AsyncResult.success(recent.value, { waiting: true })
    : thread

export const content = (
  h: H & {
    readonly queries: { readonly recentThread: RecentThread; readonly inboxPreviews: Previews }
  },
  { workspace, thread, ...sources }: Queries & MentionSources,
  state: AppModel,
  maximized: boolean,
) => {
  const settings = settingsArea(workspace, state)
  const shown = displayedThread({ workspace, thread }, h.queries.recentThread, state.selected)

  const inbox = AsyncResult.isSuccess(workspace) && settings === null && state.inboxOpen

  const queue = triageQueue({
    model: state,
    props: { selected: state.selected },
    queries: { workspace, thread },
  })

  const composing = opensNewChat(workspace, state, state.selected)
  const controls = composing || inbox ? noTriage : triage(h, workspace, queue, state)

  return [
    sheet(h, workspace, shown, state, sources, controls)
      .key('sheet')
      .attr('hidden', maximized || inbox || settings !== null ? '' : undefined),
    inbox &&
      inboxSheet(
        h,
        liveSidebar(workspace.value, thread, state.selected, state.threadChanges),
        queue,
        AsyncResult.getOrElse(h.queries.inboxPreviews, () => []),
        state,
      ).key('inbox'),
    settings !== null && settingsSheet(h, settings, workspace, state).key('settings'),
    lifecycleLine(h, workspace, state, maximized).key('lifecycle'),
  ]
}
