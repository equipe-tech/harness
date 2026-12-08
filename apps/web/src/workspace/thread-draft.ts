import type { ThreadId } from '@harness/contracts/ids'
import { SubmitThreadInput, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import {
  attachmentDraftFields,
  emptyAttachments,
  hasSendableContent,
  isUploading,
} from './attachment-draft.ts'
import { inputRetry } from './input-retry.ts'
import { emptyMessage, MessageDraft } from './message-draft.ts'

export const ThreadDraft = Schema.Struct({
  message: MessageDraft,
  submitted: Schema.NullOr(SubmitThreadInput),
  sending: Schema.Boolean,
  ...attachmentDraftFields,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ThreadDraft = typeof ThreadDraft.Type

export const blankDraft: ThreadDraft = {
  message: emptyMessage,
  submitted: null,
  sending: false,
  error: null,
  ...emptyAttachments,
}

export const updateDraft = (
  drafts: Readonly<Record<string, ThreadDraft>>,
  id: ThreadId,
  edit: (draft: ThreadDraft) => ThreadDraft,
) => ({ ...drafts, [id]: edit(drafts[id] ?? blankDraft) })

export const editedMessage = (draft: ThreadDraft, message: MessageDraft): ThreadDraft => ({
  ...draft,
  message,
  error: null,
})

export const draftBlocked = (draft: ThreadDraft, busy: boolean) =>
  busy ||
  draft.sending ||
  isUploading(draft) ||
  !hasSendableContent({ text: draft.message.text, images: draft.images })

export const retriedThreadInput = inputRetry(SubmitThreadInput)
