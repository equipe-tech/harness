import type { AppModel } from '../app-state.ts'
import type { LifecycleBatch } from './lifecycle-actions.ts'

type Item = LifecycleBatch['items'][number]

export const visibleLifecycleBatch = (model: AppModel) => {
  const { lifecycleBatch, groupEditor, groupError, groupPending, selection } = model

  if (!lifecycleBatch || lifecycleBatch.phase === 'Review' || lifecycleBatch.phase === 'Pending') {
    return lifecycleBatch
  }

  if (groupEditor || groupError || groupPending) {
    return null
  }

  if (selection && lifecycleBatch.phase === 'Results') {
    return null
  }

  return lifecycleBatch
}

export const showsLifecycleLine = ({ triage, phase }: LifecycleBatch) =>
  triage && (phase === 'Pending' || phase === 'Results')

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

  if (batch?.phase === 'Results') {
    return withRefused(batch)
  }

  return batch?.phase === 'Pending' ? null : batch
}
