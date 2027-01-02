import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { WorkspaceResult } from './app-sheet.ts'
import type { AppModel } from './app-state.ts'
import { isUploading } from './workspace/attachment-draft.ts'
import { blankDraft, pendingMessage } from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'
import { hasOpenRun, isArchived, isWorker } from './workspace/thread-summary.ts'
import { connectedWorkspace } from './workspace/workspace-connection.ts'

const idleDraft = (draft: ThreadDraft, thread: ThreadDetail) =>
  draft.edit === null &&
  draft.outbox === null &&
  !draft.sending &&
  !isUploading(draft) &&
  pendingMessage(draft, thread) === undefined

export const editControl = (
  thread: ThreadDetail,
  model: AppModel,
  workspace: WorkspaceResult,
  retained = false,
) => {
  if (
    retained ||
    thread.starting ||
    isWorker(thread) ||
    isArchived(thread, model.archives[thread.id])
  ) {
    return undefined
  }

  return connectedWorkspace(workspace) &&
    !hasOpenRun(thread) &&
    idleDraft(model.drafts[thread.id] ?? blankDraft, thread)
    ? 'Ready'
    : 'Busy'
}
