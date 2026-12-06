import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { InputAttachment } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { addAttachments, attachmentDraftFields, emptyAttachments } from './attachment-draft.ts'

export const ThreadDraft = Schema.Struct({
  text: Schema.String,
  inputId: Schema.NullOr(InputId),
  sending: Schema.Boolean,
  ...attachmentDraftFields,
  error: Schema.NullOr(WorkspaceError.fields.reason),
})

export type ThreadDraft = typeof ThreadDraft.Type

export const blankDraft = {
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

export const uploadedImages = (
  draft: ThreadDraft,
  images: ReadonlyArray<InputAttachment>,
): ThreadDraft => ({
  ...draft,
  uploading: false,
  inputId: null,
  attachments: addAttachments(draft.attachments, images),
})

export const removedImage = (draft: ThreadDraft, id: InputAttachment['id']): ThreadDraft => ({
  ...draft,
  inputId: null,
  error: null,
  attachments: draft.attachments.filter((attachment) => attachment.id !== id),
})
