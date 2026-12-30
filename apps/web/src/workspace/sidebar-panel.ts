import type { AppModel } from '../app-state.ts'
import { bulkFailurePage } from './bulk-threads.ts'
import { lifecyclePanelBatch } from './lifecycle-outcome.ts'

export const sidebarPanel = (model: AppModel) => {
  const batch = lifecyclePanelBatch(model)

  if (batch) {
    return { kind: 'Lifecycle', batch } as const
  }

  const failures = model.groupEditor === null ? bulkFailurePage(model) : null

  return { kind: 'Group', failures } as const
}
