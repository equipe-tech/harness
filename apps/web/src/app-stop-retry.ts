import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { AppMessage, idleStop, stopBlocksRun } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { hasSendableContent } from './workspace/attachment-draft.ts'
import type { StopRetry } from './workspace/components/RunStop.ts'
import { runContinuation } from './workspace/run-continuation.ts'
import { blankDraft } from './workspace/thread-draft.ts'

export const submitDraft = (id: ThreadId) => () =>
  AppMessage.SubmittedDraft({ id, newInputId: InputId.make(crypto.randomUUID()) })

export const stopRetry = (
  thread: ThreadDetail,
  state: Pick<AppModel, 'drafts' | 'settingsSaves' | 'stops'>,
  { editable, pending }: { readonly editable: boolean; readonly pending: boolean },
): StopRetry<typeof AppMessage.Type> | undefined => {
  const draft = state.drafts[thread.id] ?? blankDraft

  if (!editable || hasSendableContent({ text: draft.message.text, images: draft.images })) {
    return undefined
  }

  const continuation = runContinuation(thread, draft, {
    saving: state.settingsSaves[thread.id]?.saving === true || pending,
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
