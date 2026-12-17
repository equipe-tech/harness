import { InputId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import type { WorkspaceResult } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { runContinuation } from './workspace/run-continuation.ts'
import type { WatchedThread } from './workspace/services/WorkspaceClient.ts'
import {
  acceptsDraft,
  draftBlocked,
  retryInput,
  staleSteer,
  targetRun,
} from './workspace/thread-draft.ts'
import type { ThreadDraft } from './workspace/thread-draft.ts'

export const currentSteerView = (
  thread: typeof WatchedThread.Type,
  workspace: WorkspaceResult,
  draft: ThreadDraft,
) => {
  if (thread.status !== 'Running') {
    return true
  }

  if (!AsyncResult.isSuccess(workspace) || workspace.waiting) {
    return false
  }

  return workspace.value.reconnecting
    ? !retryInput(draft)
    : (thread.reconnectGeneration ?? 0) >= (workspace.value.reconnectGeneration ?? 0)
}

const retryActions = (thread: ThreadDetail, draft: ThreadDraft, busy: boolean) => {
  const { id } = thread
  const input = retryInput(draft)

  if (!input) {
    return { retry: undefined, cancelRetry: undefined }
  }

  const request = { id, inputId: input.inputId }

  return {
    retry:
      !busy && acceptsDraft(thread, targetRun(input))
        ? AppMessage.RetryQueuedDraft(request)
        : undefined,
    cancelRetry:
      draft.outbox !== null || staleSteer(thread, draft)
        ? AppMessage.CancelledDraftRetry(request)
        : undefined,
  }
}

export const threadDraftActions = (
  thread: ThreadDetail,
  draft: ThreadDraft,
  pending: boolean,
  busy: boolean,
) => {
  const { id, runId } = thread
  const running = thread.status === 'Running'
  const target = running ? runId : undefined
  const blocked = busy || pending || !acceptsDraft(thread, target)

  return {
    running,
    blocked: draftBlocked(draft, blocked),
    continuation: runContinuation(thread, draft, blocked),
    ...(pending ? retryActions(thread, draft, busy) : { retry: undefined, cancelRetry: undefined }),
    retryCancellation:
      draft.submission?.cancellation === 'Failed'
        ? AppMessage.CancelledDraftRetry({ id, inputId: draft.submission.input.inputId })
        : undefined,
    submit: () =>
      AppMessage.SubmittedDraft({
        id,
        ...(target && { runId: target }),
        newInputId: InputId.make(crypto.randomUUID()),
      }),
    stop: runId === undefined ? undefined : () => AppMessage.RequestedStop({ id, runId }),
  }
}
