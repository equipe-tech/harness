import type { InputId, ThreadId } from '@harness/contracts/ids'
import { sameMentions } from '@harness/contracts/mention'
import { SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { attachmentIds, hasSendableContent, isUploading } from './attachment-draft.ts'
import { withoutChips } from './chip-text.ts'
import { submittedMentions } from './image-chips.ts'
import { inputRetry } from './input-retry.ts'
import { runContinuation } from './run-continuation.ts'
import { draftBlocked } from './thread-draft.ts'
import type { DraftSubmission, ThreadDraft } from './thread-draft.ts'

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

const messageInput = (
  draft: ThreadDraft,
  { id, inputId }: Pick<Request, 'id' | 'inputId'>,
): SubmitThreadInput => {
  const mentions = submittedMentions(draft)

  return {
    id,
    inputId,
    text: draft.message.text,
    ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
    ...(mentions.length > 0 && { mentions }),
  }
}

const retriedThreadInput = inputRetry(SubmitThreadInput)

export const draftSubmission = (
  draft: ThreadDraft,
  request: Request,
): DraftSubmission | undefined => {
  const continuation = draftContinuation(draft, request)

  if (continuation?.blocked ?? draftBlocked(draft, request.busy)) {
    return undefined
  }

  const stopSequence = continuation?.stop ?? null
  const previous = draft.submission?.stopSequence === stopSequence ? draft.submission.input : null

  const input: SubmitThreadInput =
    continuation === undefined
      ? messageInput(draft, request)
      : { id: request.id, inputId: request.inputId, text: '', continuation: true }

  return { input: retriedThreadInput(previous, input), stopSequence }
}

const sameInput = Schema.toEquivalence(SubmitThreadInput)

export const unchangedDraft = (draft: ThreadDraft, input: SubmitThreadInput) => {
  if (input.continuation) {
    return !hasSendableContent({ text: draft.message.text, images: draft.images })
  }

  if (draft.submission?.restored && draft.images.length === 0) {
    const saved = withoutChips(
      { text: input.text, mentions: input.mentions ?? [] },
      (target) => target._tag === 'Image',
    )

    return (
      draft.message.text === saved.text && sameMentions(submittedMentions(draft), saved.mentions)
    )
  }

  return !isUploading(draft) && sameInput(messageInput(draft, input), input)
}
