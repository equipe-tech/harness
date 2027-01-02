import type { InputId, ThreadId } from '@harness/contracts/ids'
import { sameMentions } from '@harness/contracts/mention'
import { hasInputContent, SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema, Struct } from 'effect'

import { attachmentIds, isUploading } from './attachment-draft.ts'
import { withoutChips } from './chip-text.ts'
import { submittedMentions } from './image-chips.ts'
import { inputRetry } from './input-retry.ts'
import { replyOf, sameReply, withoutReply, withReply } from './reply-draft.ts'
import { runContinuation } from './run-continuation.ts'
import { draftBlocked } from './thread-draft.ts'
import type { DraftSubmission, ThreadDraft } from './thread-draft.ts'
import { isRunning } from './thread-summary.ts'

type Request = {
  readonly id: ThreadId
  readonly inputId: InputId
  readonly busy: boolean
  readonly stopping: boolean
  readonly thread: ThreadDetail | undefined
}

const draftContinuation = (draft: ThreadDraft, { thread, busy, stopping }: Request) =>
  thread === undefined || hasInputContent(draft.message.text, draft.images.length)
    ? undefined
    : runContinuation(thread, draft, { saving: busy, stopping })

const messageInput = (
  draft: ThreadDraft,
  { id, inputId }: Pick<Request, 'id' | 'inputId'>,
): SubmitThreadInput => {
  const { text, mentions } = withReply(
    { text: draft.message.text, mentions: submittedMentions(draft) },
    draft.reply,
  )

  return {
    id,
    inputId,
    text,
    ...(draft.images.length > 0 && { attachmentIds: attachmentIds(draft) }),
    ...(mentions.length > 0 && { mentions }),
  }
}

const retriedThreadInput = inputRetry(SubmitThreadInput)

const withoutSteering = (input: SubmitThreadInput): SubmitThreadInput =>
  Struct.omit(input, ['steers'])

const steersRun = (thread: ThreadDetail | undefined) =>
  thread !== undefined && isRunning(thread) && thread.pendingQuestion === undefined

const markedInput = (input: SubmitThreadInput, thread: ThreadDetail | undefined) =>
  !input.continuation && steersRun(thread) ? { ...input, steers: true as const } : input

export const draftSubmission = (
  draft: ThreadDraft,
  request: Request,
): DraftSubmission | undefined => {
  const continuation = draftContinuation(draft, request)

  if (continuation?.blocked ?? draftBlocked(draft, request.busy)) {
    return undefined
  }

  const stopSequence = continuation?.stop ?? null

  const previous =
    draft.submission?.stopSequence === stopSequence ? withoutSteering(draft.submission.input) : null

  const input: SubmitThreadInput =
    continuation === undefined
      ? messageInput(draft, request)
      : { id: request.id, inputId: request.inputId, text: '', continuation: true }

  return { input: markedInput(retriedThreadInput(previous, input), request.thread), stopSequence }
}

const sameInput = Schema.toEquivalence(SubmitThreadInput)

export const unchangedDraft = (draft: ThreadDraft, input: SubmitThreadInput) => {
  if (input.continuation) {
    return !hasInputContent(draft.message.text, draft.images.length)
  }

  if (draft.submission?.restored && draft.images.length === 0) {
    const saved = withoutChips(withoutReply(input), (target) => target._tag === 'Image')

    return (
      draft.message.text === saved.text &&
      sameReply(draft.reply, replyOf(input.mentions)) &&
      sameMentions(submittedMentions(draft), saved.mentions)
    )
  }

  return !isUploading(draft) && sameInput(messageInput(draft, input), withoutSteering(input))
}
