import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { hasInputContent } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { changingThread } from './app-thread-delivery.ts'
import type { ShownRow } from './workspace/components/ComposerDrawer.ts'
import type { StopRetry } from './workspace/components/RunStop.ts'
import { isDisconnected } from './workspace/environments.ts'
import { runContinuation } from './workspace/run-continuation.ts'
import { idleStop, stopBlocksRun } from './workspace/run-stop-state.ts'
import { blankDraft } from './workspace/thread-draft.ts'

export const submitDraft = (id: ThreadId) => () =>
  AppMessage.SubmittedDraft({ id, newInputId: InputId.make(crypto.randomUUID()) })

export const enterDraft = (id: ThreadId, shown: typeof ShownRow.Type | null) => () =>
  AppMessage.EnteredDraft({ id, newInputId: InputId.make(crypto.randomUUID()), shown })

export const stopRetry = (
  thread: ThreadDetail,
  state: AppModel,
  { editable, pending }: { readonly editable: boolean; readonly pending: boolean },
): StopRetry<typeof AppMessage.Type> | undefined => {
  const draft = state.drafts[thread.id] ?? blankDraft

  if (
    !editable ||
    isDisconnected(state) ||
    hasInputContent(draft.message.text, draft.images.length)
  ) {
    return undefined
  }

  const continuation = runContinuation(thread, draft, {
    saving: changingThread(state, thread.id) || pending,
    stopping: stopBlocksRun(state.stops[thread.id] ?? idleStop, thread.runId),
  })

  return (
    continuation && {
      stop: continuation.stop,
      blocked: continuation.blocked,
      sending: draft.sending,
      send: submitDraft(thread.id),
    }
  )
}
