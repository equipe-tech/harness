import type { AppModel } from '../app-state.ts'
import type { LifecycleBatch } from './lifecycle-actions.ts'

type Item = LifecycleBatch['items'][number]

const showsResults = ({ groupEditor, groupError, groupPending }: AppModel) =>
  !groupEditor && !groupError && !groupPending

export const visibleLifecycleBatch = (model: AppModel) => {
  const { lifecycleBatch, selection } = model

  if (!lifecycleBatch || lifecycleBatch.phase === 'Review' || lifecycleBatch.phase === 'Pending') {
    return lifecycleBatch
  }

  if (!showsResults(model)) {
    return null
  }

  if (selection && lifecycleBatch.phase === 'Results') {
    return null
  }

  return lifecycleBatch
}

const showsLifecycleLine = ({ triage, phase }: LifecycleBatch) =>
  triage && (phase === 'Pending' || phase === 'Results')

export const lifecycleLineBatch = (model: AppModel, hidden = false) => {
  const batch = visibleLifecycleBatch(model)

  return !hidden && model.settings === null && batch && showsLifecycleLine(batch) ? batch : null
}

const panelBatch = (model: AppModel) => {
  const batch = visibleLifecycleBatch(model)

  return batch && !showsLifecycleLine(batch) ? batch : null
}

const withItems = (batch: LifecycleBatch, keeps: (item: Item) => boolean) => {
  const items = batch.items.filter(keeps)

  return items.length > 0 ? { ...batch, items } : null
}

const succeeded = ({ receipt }: Item) => receipt !== null

export const withSucceeded = (batch: LifecycleBatch) => withItems(batch, succeeded)

export const withRefused = (batch: LifecycleBatch) => withItems(batch, (item) => !succeeded(item))

export const lifecycleNotice = (model: AppModel) => {
  const batch = panelBatch(model)

  if (batch?.phase === 'Pending') {
    return withItems(batch, ({ blocked }) => blocked === null)
  }

  return batch?.phase === 'Results' ? withSucceeded(batch) : null
}

export const lifecyclePanelBatch = (model: AppModel) => {
  const batch = panelBatch(model)

  if (batch?.phase === 'Review' || batch?.phase === 'Changed') {
    return batch
  }

  if (!showsResults(model) || model.selection !== null) {
    return null
  }

  return model.lifecycleRefusals[0] ?? (batch?.phase === 'Results' ? withRefused(batch) : null)
}
