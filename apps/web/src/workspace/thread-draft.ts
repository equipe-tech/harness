import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { attachmentDraftFields, emptyAttachments, isUploading } from './attachment-draft.ts'

export const ThreadDraft = Schema.Struct({
  text: Schema.String,
  inputId: Schema.NullOr(InputId),
  sending: Schema.Boolean,
  ...attachmentDraftFields,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ThreadDraft = typeof ThreadDraft.Type

export const blankDraft: ThreadDraft = {
  text: '',
  inputId: null,
  sending: false,
  error: null,
  ...emptyAttachments,
}

export const updateDraft = (
  drafts: Readonly<Record<string, ThreadDraft>>,
  id: ThreadId,
  edit: (draft: ThreadDraft) => ThreadDraft,
) => ({ ...drafts, [id]: edit(drafts[id] ?? blankDraft) })

export const editedText = (draft: ThreadDraft, text: string): ThreadDraft => ({
  ...draft,
  text,
  inputId: draft.text.trim() === text.trim() ? draft.inputId : null,
  error: null,
})

export const draftBlocked = (draft: ThreadDraft, busy: boolean) =>
  busy || draft.sending || isUploading(draft) || draft.text.trim().length === 0
