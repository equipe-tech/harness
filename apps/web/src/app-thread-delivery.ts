import type { ThreadId } from '@harness/contracts/ids'

import type { AppModel } from './app-state.ts'
import { deletingThread } from './workspace/thread-changes.ts'

export const changingThread = (model: AppModel, id: ThreadId) =>
  model.archives[id]?.sending ||
  model.archives[id]?.target === 'Archived' ||
  model.deletions.some((prompt) => prompt.id === id) ||
  deletingThread(model.threadChanges, id) ||
  model.settingsSaves[id]?.saving === true
