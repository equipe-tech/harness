import type { ProjectChoice } from '@harness/contracts/workspace-rpc'

import { startedChat } from './app-composer.ts'
import { AppDef } from './app-definition.ts'
import type { H } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { projectSourceDialog } from './projects/components/ProjectSourceDialog.ts'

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

export const appProjectDialog = (h: H, state: Pick<AppModel, 'projectSource'>) =>
  state.projectSource !== null &&
  projectSourceDialog(h, state.projectSource, {
    added: (project: ProjectChoice) => AppMessage.AddedProject({ project }),
    closed: AppMessage.ClosedProjectSource(),
  })
