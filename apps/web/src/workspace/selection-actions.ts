import type { AppModel } from '../app-state.ts'
import { bulkTargets } from './bulk-threads.ts'
import { showsLifecycleLine, visibleLifecycleBatch } from './lifecycle-actions.ts'
import type { WatchedWorkspace } from './services/WorkspaceClient.ts'

export const selectionMenuKey = 'selection-options'

export const showsLifecyclePanel = (model: AppModel) => {
  const batch = visibleLifecycleBatch(model)

  return batch !== null && !showsLifecycleLine(batch)
}

export const selectionBusy = (model: AppModel) =>
  showsLifecyclePanel(model) ||
  model.bulkThreads !== null ||
  model.groupEditor !== null ||
  model.groupPending

export const selectionPlans = (workspace: typeof WatchedWorkspace.Type, model: AppModel) =>
  model.selection && !selectionBusy(model) ? bulkTargets(workspace, model, model.selection) : null
