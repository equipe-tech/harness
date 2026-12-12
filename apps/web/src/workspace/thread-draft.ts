import type { ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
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

const DraftSubmission = Schema.Struct({
  input: SubmitThreadInput,
  stopSequence: Schema.NullOr(ThreadSequence),
})

export type DraftSubmission = typeof DraftSubmission.Type

export const DraftFailure = Schema.Union([WorkspaceError.fields.reason, Schema.Literal('Unsaved')])

export const ThreadDraft = Schema.Struct({
  message: MessageDraft,
  trigger: Trigger,
  recall: Schema.NullOr(PromptRecall),
  submission: Schema.NullOr(DraftSubmission),
  sending: Schema.Boolean,
  ...attachmentDraftFields,
  error: Schema.NullOr(DraftFailure),
  continuedStop: Schema.NullOr(ThreadSequence),
})

export type ThreadDraft = typeof ThreadDraft.Type

export const blankDraft: ThreadDraft = {
  message: emptyMessage,
  trigger: closedTrigger,
  recall: null,
  submission: null,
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

export const draftBlocked = (draft: ThreadDraft, busy: boolean) =>
  busy ||
  draft.sending ||
  isUploading(draft) ||
  !hasSendableContent({ text: draft.message.text, images: draft.images })
