import type { ThreadId } from '@harness/contracts/ids'

import type { AppModel } from './app-state.ts'
import { deletingThread } from './workspace/thread-changes.ts'

export const deletionStarted = (
  { deletions, threadChanges }: Pick<AppModel, 'deletions' | 'threadChanges'>,
  id: ThreadId,
) => deletions.some((prompt) => prompt.id === id) || deletingThread(threadChanges, id)

export const changingThread = (model: AppModel, id: ThreadId) =>
  model.archives[id]?.sending ||
  model.archives[id]?.target === 'Archived' ||
  deletionStarted(model, id) ||
  model.settingsSaves[id]?.saving === true
