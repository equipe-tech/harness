import type { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { sameMentions } from '@harness/contracts/mention'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { attachmentIds, hasSendableContent, isUploading } from './attachment-draft.ts'
import { withoutChips } from './chip-text.ts'
import { submittedMentions } from './image-chips.ts'
import { inputRetry } from './input-retry.ts'
import { runContinuation } from './run-continuation.ts'
import { draftBlocked, DraftInput, isContinuation, targetRun } from './thread-draft.ts'
import type { DraftSubmission, ThreadDraft } from './thread-draft.ts'

type Request = {
  readonly id: ThreadId
  readonly inputId: InputId
  readonly runId: RunId | undefined
  readonly busy: boolean
  readonly thread: ThreadDetail | undefined
}

const draftContinuation = (draft: ThreadDraft, { thread, busy }: Request) =>
  thread === undefined || hasSendableContent({ text: draft.message.text, images: draft.images })
    ? undefined
    : runContinuation(thread, draft, busy)

const messageInput = (
  draft: ThreadDraft,
  { id, inputId }: Pick<Request, 'id' | 'inputId'>,
  runId: RunId | undefined,
): DraftInput => {
  const mentions = submittedMentions(draft)

  return {
    id,
    inputId,
    ...(runId !== undefined && { runId }),
    text: draft.message.text,
    ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
    ...(mentions.length > 0 && { mentions }),
  }
}

const retriedThreadInput = inputRetry(DraftInput)

const previousInput = (draft: ThreadDraft, stop: number | null, runId: RunId | undefined) => {
  const { submission } = draft

  return submission?.stopSequence === stop && targetRun(submission.input) === runId
    ? submission.input
    : null
}

export const draftSubmission = (
  draft: ThreadDraft,
  request: Request,
): DraftSubmission | undefined => {
  const continuation = draftContinuation(draft, request)

  if (continuation?.blocked ?? draftBlocked(draft, request.busy)) {
    return undefined
  }

  const stopSequence = continuation?.stop ?? null
  const previous = previousInput(draft, stopSequence, request.runId)

  const input: DraftInput =
    continuation === undefined
      ? messageInput(draft, request, request.runId)
      : { id: request.id, inputId: request.inputId, text: '', continuation: true }

  return { input: retriedThreadInput(previous, input), stopSequence }
}

const sameInput = Schema.toEquivalence(DraftInput)

export const unchangedDraft = (draft: ThreadDraft, input: DraftInput) => {
  if (isContinuation(input)) {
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

  return !isUploading(draft) && sameInput(messageInput(draft, input, targetRun(input)), input)
}
