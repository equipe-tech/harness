import type { ThreadId } from '@harness/contracts/ids'
import { AsyncResult } from 'effect/reactivity'

import { liveSidebar } from './app-queries.ts'
import { appSettingsMenu, settingsSheet } from './app-settings.ts'
import { isComposing, sheet } from './app-sheet.ts'
import type { H, ThreadResult, WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { sidebar } from './workspace/components/Sidebar.ts'
import type { SidebarView } from './workspace/components/Sidebar.ts'
import type { FileSearch } from './workspace/file-mentions.ts'

const sidebarActions = (preview: boolean) => ({
  pickedThread: (id: ThreadId) => AppMessage.PickedThread({ id }),
  switchedView: (view: SidebarView) => AppMessage.SwitchedView({ view }),
  toggledProject: (project: string) => AppMessage.ToggledProject({ project }),
  changedSearch: (text: string) => AppMessage.ChangedSearch({ text }),
  toggledSearch: AppMessage.ToggledSearch(),
  closedSidebar: AppMessage.ClosedSidebar(),
  startedChat: !preview && AppMessage.StartedChat({}),
  archivedThread: !preview && ((id: ThreadId) => AppMessage.RequestedArchive({ id })),
  unarchivedThread: !preview && ((id: ThreadId) => AppMessage.RequestedUnarchive({ id })),
  openedSettings: AppMessage.OpenedSettings(),
})

type Queries = {
  readonly workspace: WorkspaceResult
  readonly thread: ThreadResult
}

const settingsArea = (workspace: WorkspaceResult, state: AppModel) =>
  AsyncResult.isSuccess(workspace) ? state.settings : null

export const navigation = (h: H, { workspace, thread }: Queries, state: AppModel) => {
  const settings = settingsArea(workspace, state)

  if (settings !== null) {
    return appSettingsMenu(h, settings, state)
  }

  return (
    AsyncResult.isSuccess(workspace) &&
    sidebar(
      h,
      liveSidebar(workspace.value, thread, state.selected),
      isComposing(workspace, state.composing, state.selected)
        ? { ...state, selected: null }
        : state,
      sidebarActions(workspace.value.preview),
    )
  )
}

export const content = (
  h: H,
  { workspace, thread, files }: Queries & { readonly files: FileSearch },
  state: AppModel,
  maximized: boolean,
) => {
  const settings = settingsArea(workspace, state)

  return [
    sheet(h, workspace, thread, state, files)
      .key('sheet')
      .attr('hidden', maximized || settings !== null ? '' : undefined),
    settings !== null && settingsSheet(h, settings, workspace, state).key('settings'),
  ]
}
