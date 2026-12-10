import type { InputId, ThreadId } from '@harness/contracts/ids'
import type { SubmitThreadInput, ThreadDetail } from '@harness/contracts/workspace-rpc'

import { attachmentIds, hasSendableContent } from './attachment-draft.ts'
import { submittedMentions } from './image-chips.ts'
import { runContinuation } from './run-continuation.ts'
import { draftBlocked, retriedThreadInput } from './thread-draft.ts'
import type { ThreadDraft } from './thread-draft.ts'

type Request = {
  readonly id: ThreadId
  readonly inputId: InputId
  readonly busy: boolean
  readonly stopping: boolean
  readonly thread: ThreadDetail | undefined
}

const draftContinuation = (draft: ThreadDraft, { thread, busy, stopping }: Request) =>
  thread === undefined || hasSendableContent({ text: draft.message.text, images: draft.images })
    ? undefined
    : runContinuation(thread, draft, { saving: busy, stopping })

const messageInput = (draft: ThreadDraft, { id, inputId }: Request): SubmitThreadInput => {
  const mentions = submittedMentions(draft)

  return {
    id,
    inputId,
    text: draft.message.text,
    ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
    ...(mentions.length > 0 && { mentions }),
  }
}

export const draftSubmission = (
  draft: ThreadDraft,
  request: Request,
): { readonly input: SubmitThreadInput; readonly continuedStop: number | null } | undefined => {
  const continuation = draftContinuation(draft, request)

  if (continuation !== undefined) {
    return continuation.blocked
      ? undefined
      : {
          input: retriedThreadInput(draft.submitted, {
            id: request.id,
            inputId: request.inputId,
            text: '',
            continuation: true,
          }),
          continuedStop: continuation.stop,
        }
  }

  return draftBlocked(draft, request.busy)
    ? undefined
    : {
        input: retriedThreadInput(draft.submitted, messageInput(draft, request)),
        continuedStop: null,
      }
}
