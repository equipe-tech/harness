import type { ThreadId } from '@harness/contracts/ids'
import type { NewChat, ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { MentionSources } from './app-commands.ts'
import { liveSidebar } from './app-queries.ts'
import { appSettingsMenu, appUsage, settingsSheet } from './app-settings.ts'
import { isComposing, sheet } from './app-sheet.ts'
import type { H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import type { ProjectSource } from './projects/project-sources.ts'
import { sidebar } from './workspace/components/Sidebar.ts'
import type { SidebarView } from './workspace/components/Sidebar.ts'
import { UpdatePill } from './workspace/components/UpdatePill.ts'
import type { ThreadAction } from './workspace/thread-organization.ts'

const sidebarActions = (preview: boolean) => ({
  pickedThread: (id: ThreadId) => AppMessage.PickedThread({ id }),
  hoveredThread: (id: ThreadId | null) => AppMessage.HoveredThread({ id }),
  switchedView: (view: SidebarView) => AppMessage.SwitchedView({ view }),
  toggledProject: (project: string) => AppMessage.ToggledProject({ project }),
  changedSearch: (text: string) => AppMessage.ChangedSearch({ text }),
  toggledSearch: AppMessage.ToggledSearch(),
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
  changedProjectOptions: (project: string, open: boolean) =>
    AppMessage.ChangedProjectOptions({ project, open }),
  startedProjectRename:
    !preview &&
    ((project: string, name: string) => AppMessage.StartedProjectRename({ project, name })),
  openedProjectSettings: (project: string) => AppMessage.OpenedProjectSettings({ project }),
  editedProjectName: (name: string) => AppMessage.EditedProjectName({ name }),
  submittedProjectName: AppMessage.SubmittedProjectName(),
  cancelledProjectRename: AppMessage.CancelledProjectRename(),
  deletedThread: !preview && ((id: ThreadId) => AppMessage.RequestedDelete({ id })),
  changedThreadMenu:
    !preview && ((id: ThreadId, open: boolean) => AppMessage.ChangedThreadMenu({ id, open })),
  pickedThreadAction: (id: ThreadId, action: ThreadAction) =>
    AppMessage.PickedThreadAction({ id, action }),
  editedThreadTitle: (title: string) => AppMessage.EditedThreadTitle({ title }),
  submittedThreadTitle: AppMessage.SubmittedThreadTitle(),
  cancelledThreadRename: AppMessage.CancelledThreadRename(),
})

const previewActions = sidebarActions(true)
const liveActions = sidebarActions(false)

type Queries = {
  readonly workspace: WorkspaceResult
  readonly thread: ThreadResult
}

type Projects = AsyncResult.AsyncResult<NewChat, WorkspaceError>

const settingsArea = (workspace: WorkspaceResult, state: AppModel) =>
  AsyncResult.isSuccess(workspace) ? state.settings : null

const updatePill = (h: H, { desktopUpdate }: AppModel) =>
  desktopUpdate !== null &&
  UpdatePill(h, {
    props: { update: desktopUpdate },
    onEmit: { Requested: ({ action }) => AppMessage.RequestedDesktopUpdate({ action }) },
  })

export const navigation = (
  h: H,
  { workspace, thread, projects }: Queries & { readonly projects: Projects },
  state: AppModel,
) => {
  const settings = settingsArea(workspace, state)

  if (settings !== null) {
    return appSettingsMenu(h, settings, state)
  }

  if (!AsyncResult.isSuccess(workspace)) {
    return h.div.class('sidebar').attr('aria-hidden', 'true')
  }

  return sidebar(
    h,
    liveSidebar(workspace.value, thread, state.selected, state.threadChanges),
    {
      ...state,
      reconnecting: workspace.value.reconnecting === true,
      ...(isComposing(workspace, state.composing, state.selected) && { selected: null }),
      noProjects: AsyncResult.isSuccess(projects) && projects.value.projects.length === 0,
    },
    workspace.value.preview ? previewActions : liveActions,
    appUsage(h, state, state.usageDialogOpen ? 'Dialog' : 'Summary'),
    updatePill(h, state),
  )
}

type RecentThread = AsyncResult.AsyncResult<ThreadDetail | null>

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
  h: H & { readonly queries: { readonly recentThread: RecentThread } },
  { workspace, thread, ...sources }: Queries & MentionSources,
  state: AppModel,
  maximized: boolean,
) => {
  const settings = settingsArea(workspace, state)
  const shown = displayedThread({ workspace, thread }, h.queries.recentThread, state.selected)

  return [
    sheet(h, workspace, shown, state, sources)
      .key('sheet')
      .attr('hidden', maximized || settings !== null ? '' : undefined),
    settings !== null && settingsSheet(h, settings, workspace, state).key('settings'),
  ]
}
