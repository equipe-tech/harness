import type { InputId } from '@harness/contracts/ids'
import { attachmentCountLimit, InputAttachment } from '@harness/contracts/input-attachment'
import { AttachmentRejection } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const attachmentDraftFields = {
  attachments: Schema.Array(InputAttachment),
  uploading: Schema.Boolean,
  uploadError: Schema.NullOr(WorkspaceError.fields.reason),
}

export const SelectedFiles = Schema.Array(Schema.instanceOf(File))

export const emptyAttachments = { attachments: [], uploading: false, uploadError: null }

export const attachmentFailureCopy: Record<AttachmentRejection, string> = {
  InvalidAttachmentType: 'Attach a PNG, JPEG, GIF, or WebP image.',
  AttachmentTooLarge: 'An image exceeds the attachment size limit.',
  TooManyAttachments: 'Remove an attachment before adding more images.',
  UnknownAttachment: 'An attachment is no longer available. Attach it again.',
  ImageInputUnsupported: 'This model does not accept images.',
  QuestionAttachmentsUnsupported: 'Answer the pending question without attachments.',
}

export const uploadFailureText = (reason: WorkspaceError['reason'] | null) => {
  if (reason === null) {
    return undefined
  }

  return Schema.is(AttachmentRejection)(reason)
    ? attachmentFailureCopy[reason]
    : 'Could not upload the images. Select them again to retry.'
}

export const uploadedImages = (
  draft: { readonly attachments: ReadonlyArray<InputAttachment>; readonly inputId: InputId | null },
  uploaded: ReadonlyArray<InputAttachment>,
) => {
  const attachments = Array.from(
    new Map(
      [...draft.attachments, ...uploaded].map((attachment) => [attachment.id, attachment]),
    ).values(),
  )

  if (attachments.length > attachmentCountLimit) {
    return { ...draft, uploading: false, uploadError: 'TooManyAttachments' as const }
  }

  return {
    attachments,
    inputId: attachments.length === draft.attachments.length ? draft.inputId : null,
    uploading: false,
    uploadError: null,
  }
}
