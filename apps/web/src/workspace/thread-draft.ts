import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { SteerThreadRun, SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import {
  attachmentDraftFields,
  emptyAttachments,
  hasSendableContent,
  isUploading,
} from './attachment-draft.ts'
import { closedTrigger, Trigger } from './composer-trigger.ts'
import { emptyMessage, MessageDraft } from './message-draft.ts'
import { PromptRecall } from './prompt-history.ts'
import { isArchived, isWorker } from './thread-summary.ts'
import { isUserMessage } from './turns.ts'

export const PendingMessage = Schema.Struct({ inputId: InputId, text: Schema.String })

export const submittedMessage = (
  { inputId, text }: typeof PendingMessage.Type,
  images: ThreadDraft['images'],
) => ({
  inputId,
  text: text.trim() === '' ? images.map(({ file }) => file.name).join(', ') : text,
})

export const DraftInput = Schema.Union([SteerThreadRun, SubmitThreadInput]).annotate({
  parseOptions: { onExcessProperty: 'error' },
})

export type DraftInput = typeof DraftInput.Type

export const targetRun = (input: DraftInput) => ('runId' in input ? input.runId : undefined)

export const isContinuation = (input: DraftInput) => 'continuation' in input && input.continuation

export const acceptsDraft = (thread: ThreadDetail, runId: RunId | undefined) =>
  !thread.starting &&
  !isWorker(thread) &&
  thread.status !== 'Waiting' &&
  thread.pendingQuestion === undefined &&
  (runId === undefined
    ? thread.status !== 'Running'
    : thread.status === 'Running' && thread.runId === runId && !isArchived(thread))

const DraftSubmission = Schema.Struct({
  input: DraftInput,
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
      input: DraftInput,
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

const expectedEcho = (thread: ThreadId, draft: ThreadDraft) => {
  if (draft.awaitingEcho) {
    return draft.awaitingEcho
  }

  const input = draft.submission?.input

  return input?.id === thread && !isContinuation(input) ? input : undefined
}

export const echoedInput = (thread: ThreadDetail, draft: ThreadDraft) => {
  const inputId = expectedEcho(thread.id, draft)?.inputId
  const input = draft.awaitingEcho?.retry?.input ?? draft.submission?.input
  const canAnswer = input === undefined || targetRun(input) === undefined

  return inputId !== undefined &&
    thread.timeline.some(
      (entry) =>
        (isUserMessage(entry) || (canAnswer && entry._tag === 'Answer')) &&
        entry.inputId === inputId,
    )
    ? inputId
    : undefined
}

const sendingMessage = ({ sending, submission, images, outbox }: ThreadDraft) => {
  if ((!sending && outbox === null) || submission === null || isContinuation(submission.input)) {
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

export const retryInput = ({ outbox, sending, submission, awaitingEcho }: ThreadDraft) => {
  if (outbox !== null && !sending) {
    return submission?.input
  }

  return awaitingEcho?.retry?.status === 'Ready' ? awaitingEcho.retry.input : undefined
}

export const staleSteer = (thread: ThreadDetail, draft: ThreadDraft) => {
  const input = retryInput(draft)

  return input && 'runId' in input && !acceptsDraft(thread, input.runId)
}

export const acceptsImages = (thread: ThreadDetail, draft: ThreadDraft, saving: boolean) =>
  thread.imageInput === true &&
  thread.coordinator === undefined &&
  thread.status !== 'Waiting' &&
  !draft.sending &&
  !saving

export const draftBlocked = (draft: ThreadDraft, busy: boolean) =>
  busy ||
  draft.sending ||
  isUploading(draft) ||
  !hasSendableContent({ text: draft.message.text, images: draft.images })
