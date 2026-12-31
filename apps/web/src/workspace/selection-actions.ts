import type { AppModel } from '../app-state.ts'
import { bulkTargets } from './bulk-threads.ts'
import { lifecyclePanelBatch } from './lifecycle-outcome.ts'
import type { WatchedWorkspace } from './services/WorkspaceClient.ts'

export const selectionMenuKey = 'selection-options'

export const selectionBusy = (model: AppModel) =>
  lifecyclePanelBatch(model) !== null || model.groupEditor !== null || model.groupPending

export const selectionPlans = (workspace: typeof WatchedWorkspace.Type, model: AppModel) =>
  model.selection && !selectionBusy(model) ? bulkTargets(workspace, model, model.selection) : null
