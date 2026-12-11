import type { ThreadId } from '@harness/contracts/ids'
import { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import {
  attachmentDraftFields,
  emptyAttachments,
  hasSendableContent,
  isUploading,
} from './attachment-draft.ts'
import { closedTrigger, Trigger } from './composer-trigger.ts'
import { inputRetry } from './input-retry.ts'
import { emptyMessage, MessageDraft } from './message-draft.ts'
import { PromptRecall } from './prompt-history.ts'

export const ThreadDraft = Schema.Struct({
  message: MessageDraft,
  trigger: Trigger,
  recall: Schema.NullOr(PromptRecall),
  submitted: Schema.NullOr(SubmitThreadInput),
  sending: Schema.Boolean,
  ...attachmentDraftFields,
  error: Schema.NullOr(WorkspaceError.fields.reason),
  continuedStop: Schema.NullOr(Schema.Number),
})

export type ThreadDraft = typeof ThreadDraft.Type

export const blankDraft: ThreadDraft = {
  message: emptyMessage,
  trigger: closedTrigger,
  recall: null,
  submitted: null,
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

export const retriedThreadInput = inputRetry(SubmitThreadInput)
