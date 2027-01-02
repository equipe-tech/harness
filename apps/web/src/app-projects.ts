import type { ThreadId } from '@harness/contracts/ids'
import type { ProjectChoice } from '@harness/contracts/workspace-rpc'
import { Command } from 'effect/ui'

import { startedChat } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import { openedSettings } from './app-settings.ts'
import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { navigated } from './app-thread-navigation.ts'
import { projectSourceDialog } from './projects/components/ProjectSourceDialog.ts'
import { RenameProject } from './projects/project-commands.ts'
import {
  editedRename,
  failedRename,
  renamedTo,
  settledRename,
  startedRename,
} from './workspace/inline-rename.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { changedHeadingMenu } from './workspace/sidebar-groups.ts'
import { closedPanel } from './workspace/worker-panel.ts'

export const changedProjectMenu = AppDef.update('ChangedProjectMenu', ($, { open }) =>
  $.evolve({ projectMenu: open }),
)

export const pickedProjectSource = AppDef.update('PickedProjectSource', ($, { source }) =>
  $.evolve({ projectMenu: false, projectSource: source, panelOpen: false }),
)

export const closedProjectSource = AppDef.update('ClosedProjectSource', ($) =>
  $.evolve({ projectSource: null }),
)

export const addedProject = AppDef.update('AddedProject', ($, { project }) =>
  $.combine(
    ($) => $.evolve({ projectSource: null }),
    ($) => startedChat($, AppMessage.StartedChat({ project: project.path })),
  ),
)

export const importedThread = AppDef.update('ImportedThread', ($, { id }) =>
  $.evolve({
    ...navigated,
    projectSource: null,
    selected: id,
    created: id,
    composing: false,
    workerPanel: closedPanel,
  }).run(RememberThread.make({ id }).pipe(Command.asNoop)),
)

export const changedProjectOptions = AppDef.update(
  'ChangedProjectOptions',
  ($, { project, open, context }) =>
    $.evolve({
      projectOptions: (current) => changedHeadingMenu(current, { key: project, context }, open),
    }),
)

export const startedProjectRename = AppDef.update('StartedProjectRename', ($, { project, name }) =>
  $.evolve({ projectOptions: null, projectRename: startedRename(project, name) }),
)

export const editedProjectName = AppDef.update('EditedProjectName', ($, { name }) =>
  $.evolve({ projectRename: (rename) => editedRename(rename, name) }),
)

export const submittedProjectName = AppDef.update('SubmittedProjectName', ($) => {
  const rename = $.model.projectRename

  if (rename === null || rename.saving) {
    return $.model
  }

  const name = renamedTo(rename)

  if (name === null) {
    return $.evolve({ projectRename: null })
  }

  const project = rename.target

  return $.evolve({ projectRename: { ...rename, saving: true, error: null } }).run(
    RenameProject.make({ path: project, name }).pipe(
      Command.match({
        onSuccess: () => AppMessage.RenamedProject({ project }),
        onFailure: ({ reason }) => AppMessage.FailedProjectRename({ project, reason }),
      }),
    ),
  )
})

export const renamedProject = AppDef.update('RenamedProject', ($, { project }) =>
  $.evolve({ projectRename: (rename) => settledRename(rename, project) }),
)

export const failedProjectRename = AppDef.update('FailedProjectRename', ($, { project, reason }) =>
  $.evolve({ projectRename: (rename) => failedRename(rename, project, reason) }),
)

export const cancelledProjectRename = AppDef.update('CancelledProjectRename', ($) =>
  $.model.projectRename?.saving === true ? $.model : $.evolve({ projectRename: null }),
)

export const openedProjectSettings = AppDef.update('OpenedProjectSettings', ($, { project }) =>
  $.evolve({
    ...openedSettings($.model),
    settings: 'Projects',
    settingsProject: project,
    projectOptions: null,
  }),
)

export const appProjectDialog = (h: H, state: Pick<AppModel, 'projectSource'>) =>
  state.projectSource !== null &&
  projectSourceDialog(h, state.projectSource, {
    added: (project: ProjectChoice) => AppMessage.AddedProject({ project }),
    imported: (id: ThreadId) => AppMessage.ImportedThread({ id }),
    closed: AppMessage.ClosedProjectSource(),
  })
