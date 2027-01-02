import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import {
  hasInputContent,
  SubmitThreadInput,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { attachmentDraftFields, emptyAttachments, isUploading } from './attachment-draft.ts'
import { closedTrigger, Trigger } from './composer-trigger.ts'
import { emptyMessage, MessageDraft } from './message-draft.ts'
import { PromptRecall } from './prompt-history.ts'
import { SideStart } from './side-start.ts'
import { isWorker } from './thread-summary.ts'
import { isUserMessage } from './turns.ts'

export const PendingMessage = Schema.Struct({ inputId: InputId, text: Schema.String })

export const submittedMessage = (
  { inputId, text }: typeof PendingMessage.Type,
  images: ThreadDraft['images'],
) => ({
  inputId,
  text: text.trim() === '' ? images.map(({ file }) => file.name).join(', ') : text,
})

const DraftSubmission = Schema.Struct({
  input: SubmitThreadInput,
  stopSequence: Schema.NullOr(ThreadSequence),
  restored: Schema.optionalKey(Schema.Literal(true)),
  imageNames: Schema.optionalKey(Schema.String),
  cancellation: Schema.optionalKey(Schema.Literals(['Saving', 'Failed'])),
})

export type DraftSubmission = typeof DraftSubmission.Type

export const DraftFailure = Schema.Union([WorkspaceError.fields.reason, Schema.Literal('Unsaved')])

const AwaitingEcho = Schema.Struct({
  ...PendingMessage.fields,
  retry: Schema.optionalKey(
    Schema.Struct({
      input: SubmitThreadInput,
      status: Schema.Literals(['Waiting', 'Ready', 'Retrying']),
    }),
  ),
})

const Outbox = Schema.Union([
  Schema.Literal('Manual'),
  Schema.Struct({
    navigation: Schema.Natural,
    sequence: Schema.Natural,
    disconnected: Schema.Boolean,
  }),
])

export const ThreadDraft = Schema.Struct({
  side: Schema.NullOr(SideStart),
  outbox: Schema.NullOr(Outbox),
  message: MessageDraft,
  trigger: Trigger,
  recall: Schema.NullOr(PromptRecall),
  submission: Schema.NullOr(DraftSubmission),
  awaitingEcho: Schema.NullOr(AwaitingEcho),
  sending: Schema.Boolean,
  ...attachmentDraftFields,
  error: Schema.NullOr(DraftFailure),
  continuedStop: Schema.NullOr(ThreadSequence),
})

export type ThreadDraft = typeof ThreadDraft.Type

export const blankDraft: ThreadDraft = {
  side: null,
  message: emptyMessage,
  outbox: null,
  trigger: closedTrigger,
  recall: null,
  submission: null,
  awaitingEcho: null,
  sending: false,
  error: null,
  continuedStop: null,
  ...emptyAttachments,
}

export const updateDraft = (
  drafts: Readonly<Record<string, ThreadDraft>>,
  id: ThreadId,
  edit: (draft: ThreadDraft) => ThreadDraft,
) => ({ ...drafts, [id]: edit(drafts[id] ?? blankDraft) })

export const outboxHeld = (
  drafts: Readonly<Record<string, ThreadDraft>>,
  id: string,
): Readonly<Record<string, ThreadDraft>> => {
  const draft = drafts[id]

  return draft === undefined
    ? drafts
    : { ...drafts, [id]: { ...draft, error: null, outbox: draft.outbox ? 'Manual' : null } }
}

export const echoedInput = (thread: ThreadDetail, draft: ThreadDraft) => {
  const input = draft.submission?.input

  const inputId =
    draft.awaitingEcho?.inputId ??
    (input?.id === thread.id && !input.continuation ? input.inputId : undefined)

  return inputId !== undefined &&
    thread.timeline.some(
      (entry) => (isUserMessage(entry) || entry._tag === 'Answer') && entry.inputId === inputId,
    )
    ? inputId
    : undefined
}

const sendingMessage = ({ sending, submission, images, outbox }: ThreadDraft) => {
  if ((!sending && outbox === null) || submission === null || submission.input.continuation) {
    return undefined
  }

  return submission.imageNames && images.length === 0 && submission.input.text.trim() === ''
    ? { inputId: submission.input.inputId, text: submission.imageNames }
    : submittedMessage(submission.input, images)
}

export const pendingMessage = (draft: ThreadDraft, thread: ThreadDetail | undefined) => {
  const pending = draft.awaitingEcho ?? sendingMessage(draft)

  return pending && thread && echoedInput(thread, draft) !== undefined ? undefined : pending
}

const retryInput = ({ outbox, sending, submission, awaitingEcho }: ThreadDraft) => {
  if (outbox !== null && !sending) {
    return submission?.input
  }

  return awaitingEcho?.retry?.status === 'Ready' ? awaitingEcho.retry.input : undefined
}

export const queuedRetry = (draft: ThreadDraft, thread: ThreadDetail, blocked: boolean) => {
  const input = retryInput(draft)

  return input?.id === thread.id &&
    !isWorker(thread) &&
    !blocked &&
    echoedInput(thread, draft) === undefined
    ? input
    : undefined
}

export const acceptsImages = (thread: ThreadDetail, draft: ThreadDraft, saving: boolean) =>
  thread.imageInput === true &&
  !isWorker(thread) &&
  thread.status !== 'Waiting' &&
  !draft.sending &&
  !saving

export const draftBlocked = (draft: ThreadDraft, busy: boolean) =>
  busy ||
  draft.sending ||
  isUploading(draft) ||
  !hasInputContent(draft.message.text, draft.images.length)
