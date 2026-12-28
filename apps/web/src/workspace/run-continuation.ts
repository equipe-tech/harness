import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { ThreadDraft } from './thread-draft.ts'
import { isWorker } from './thread-summary.ts'

type Pending = { readonly saving: boolean; readonly stopping: boolean }

const continuableStop = (thread: ThreadDetail, draft: ThreadDraft) =>
  thread.status === 'Running' ||
  isWorker(thread) ||
  thread.pendingQuestion !== undefined ||
  thread.stopSequence === draft.continuedStop
    ? undefined
    : thread.stopSequence

export const runContinuation = (thread: ThreadDetail, draft: ThreadDraft, pending: Pending) => {
  const stop = continuableStop(thread, draft)

  return stop === undefined
    ? undefined
    : { stop, blocked: pending.saving || pending.stopping || draft.sending }
}
