import { Effect } from 'effect'
import { Command, Component, Query } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { AppModel } from './app-state.ts'
import { remoteEnvironment } from './workspace/environments.ts'
import { ProjectsTag } from './workspace/projects-tag.ts'

const refresh = Command.make('workspace/RefreshProjects', {}, () =>
  Query.invalidate(ProjectsTag).pipe(Effect.as(Component.noop)),
)

export const dormant = (model: AppModel) =>
  model.parked && !model.creating && !model.newChatDraft?.images.length

const received = AppDef.update('ReceivedEnvironments', ($, { directory, parked, focused }) => {
  const before = remoteEnvironment($.model)?.state
  const current = remoteEnvironment({ environments: directory })?.state
  const resumed = current === 'Online' && before !== 'Online'
  const leaving = !$.model.parked && parked
  const disconnected = before === 'Online' && current !== 'Online'

  return $.evolve({
    environments: directory,
    parked,
    focused,
    ...((leaving || disconnected) && { manualNavigation: $.model.manualNavigation + 1 }),
    ...(leaving && {
      panelOpen: false,
      palette: null,
      projectMenu: false,
      hoveredThread: null,
    }),
  }).run(...(resumed ? [refresh.make()] : []))
})

export const environmentUpdates = {
  ChangedDestination: AppDef.update('ChangedDestination', ($, event) =>
    $.model.parked || !$.model.desktop ? $.model : $.emit(event),
  ),
  ChoseEnvironment: AppDef.update('ChoseEnvironment', ($, action) =>
    $.model.parked ? $.model : $.evolve({ palette: null, panelOpen: false }).emit(action),
  ),
  ConnectedEnvironment: AppDef.update('ConnectedEnvironment', ($, action) => $.emit(action)),
  RefreshedEnvironments: AppDef.update('RefreshedEnvironments', ($, action) => $.emit(action)),
  ReceivedEnvironments: received,
  PreparedRepository: AppDef.update('PreparedRepository', ($, action) =>
    remoteEnvironment($.model)?.state === 'Online' && !$.model.parked
      ? $.evolve({ projectMenu: false }).emit(action)
      : $.evolve({ projectMenu: false }),
  ),
  DismissedPreparation: AppDef.update('DismissedPreparation', ($, action) => $.emit(action)),
  RefreshedProjects: AppDef.update('RefreshedProjects', ($) => $.run(refresh.make())),
}
