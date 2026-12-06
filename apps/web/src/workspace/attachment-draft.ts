import { InputAttachment } from '@harness/contracts/input-attachment'
import type { AttachmentRejection } from '@harness/contracts/input-attachment'
import { Schema } from 'effect'

export const attachmentDraftFields = {
  attachments: Schema.Array(InputAttachment),
  uploading: Schema.Boolean,
}

export const SelectedFiles = Schema.Array(Schema.instanceOf(File))

export const emptyAttachments = { attachments: [], uploading: false }

export const attachmentFailureCopy: Record<AttachmentRejection, string> = {
  InvalidAttachmentType: 'Attach a PNG, JPEG, GIF, or WebP image.',
  AttachmentTooLarge: 'An image exceeds the attachment size limit.',
  TooManyAttachments: 'Remove an attachment before adding more images.',
  UnknownAttachment: 'An attachment is no longer available. Attach it again.',
  ImageInputUnsupported: 'This model does not accept images.',
  QuestionAttachmentsUnsupported: 'Answer the pending question without attachments.',
}

export const addAttachments = (
  current: ReadonlyArray<InputAttachment>,
  uploaded: ReadonlyArray<InputAttachment>,
) =>
  Array.from(
    new Map([...current, ...uploaded].map((attachment) => [attachment.id, attachment])).values(),
  )
