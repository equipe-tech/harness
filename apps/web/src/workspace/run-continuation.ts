import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import type { ThreadDraft } from './thread-draft.ts'

const continuableStop = (thread: ThreadDetail, draft: ThreadDraft) =>
  thread.status === 'Running' ||
  thread.coordinator !== undefined ||
  thread.pendingQuestion !== undefined ||
  thread.stopSequence === draft.continuedStop
    ? undefined
    : thread.stopSequence

export const runContinuation = (thread: ThreadDetail, draft: ThreadDraft, busy: boolean) => {
  const stop = continuableStop(thread, draft)

  return stop === undefined ? undefined : { stop, blocked: busy || draft.sending }
}
