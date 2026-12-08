import type { InputId } from '@harness/contracts/ids'
import {
  AttachmentRejection,
  attachmentCountLimit,
  attachmentSizeLimit,
  ImageMediaType,
  InputAttachment,
} from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array, Equivalence, Schema } from 'effect'
import { UiSchema } from 'effect/ui'

type Reason = WorkspaceError['reason']

export const ImageKey = Schema.NonEmptyString.pipe(Schema.brand('ImageKey'))

export type ImageKey = typeof ImageKey.Type

export const PickedImage = Schema.Struct({ key: ImageKey, file: Schema.instanceOf(File) })

export type PickedImage = typeof PickedImage.Type

export const PickedImages = Schema.Array(PickedImage)

export const DraftImage = UiSchema.TaggedEnum({
  Uploading: PickedImage.fields,
  Uploaded: { ...PickedImage.fields, attachment: InputAttachment },
})

export type DraftImage = typeof DraftImage.Type

export const attachmentDraftFields = {
  images: Schema.Array(DraftImage),
  uploadError: Schema.NullOr(WorkspaceError.fields.reason),
}

export const emptyAttachments = { images: [], uploadError: null }

export const pickedImages = (files: ReadonlyArray<File>): ReadonlyArray<PickedImage> =>
  files.map((file) => ({ key: ImageKey.make(crypto.randomUUID()), file }))

export const attachmentFailureCopy: Record<AttachmentRejection, string> = {
  InvalidAttachmentType: 'Attach a PNG, JPEG, GIF, or WebP image.',
  AttachmentTooLarge: 'An image exceeds the attachment size limit.',
  TooManyAttachments: 'Remove an attachment before adding more images.',
  UnknownAttachment: 'An attachment is no longer available. Attach it again.',
  ImageInputUnsupported: 'This model does not accept images.',
  QuestionAttachmentsUnsupported: 'Answer the pending question without attachments.',
}

export const uploadFailureText = (reason: Reason | null) => {
  if (reason === null) {
    return undefined
  }

  return Schema.is(AttachmentRejection)(reason)
    ? attachmentFailureCopy[reason]
    : 'Could not upload the images. Select them again to retry.'
}

type AttachmentDraft = {
  readonly images: ReadonlyArray<DraftImage>
  readonly uploadError: Reason | null
  readonly inputId: InputId | null
  readonly sending: boolean
  readonly error: Reason | null
}

export const isUploading = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.some(DraftImage.is('Uploading'))

export const isFull = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.length >= attachmentCountLimit

export const attachmentIds = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.flatMap((image) => (image._tag === 'Uploaded' ? [image.attachment.id] : []))

export const limitNotice = (draft: Pick<AttachmentDraft, 'images'>) =>
  isFull(draft) ? attachmentFailureCopy.TooManyAttachments : undefined

const rejection = (file: File, count: number): AttachmentRejection | undefined => {
  if (file.type !== '' && !Schema.is(ImageMediaType)(file.type)) {
    return 'InvalidAttachmentType'
  }

  if (file.size > attachmentSizeLimit) {
    return 'AttachmentTooLarge'
  }

  return count >= attachmentCountLimit ? 'TooManyAttachments' : undefined
}

export const addedImages = <D extends AttachmentDraft>(
  draft: D,
  picked: ReadonlyArray<PickedImage>,
) => {
  if (draft.sending) {
    return { draft, uploads: [] }
  }

  const uploads: Array<PickedImage> = []
  let uploadError: AttachmentRejection | null = null

  for (const image of picked) {
    const rejected = rejection(image.file, draft.images.length + uploads.length)

    if (rejected === undefined) {
      uploads.push(image)
    } else {
      uploadError ??= rejected
    }
  }

  return {
    draft: {
      ...draft,
      images: [...draft.images, ...uploads.map(DraftImage.Uploading)],
      uploadError,
      error: null,
    },
    uploads,
  }
}

export const uploadedImage = <D extends AttachmentDraft>(
  draft: D,
  key: ImageKey,
  attachment: InputAttachment,
): D => {
  if (!draft.images.some((image) => image.key === key)) {
    return draft
  }

  const images = Array.dedupeWith(
    draft.images.map((image) =>
      image.key === key ? DraftImage.Uploaded({ key, file: image.file, attachment }) : image,
    ),
    (first, second) =>
      first.key === second.key ||
      (first._tag === 'Uploaded' &&
        second._tag === 'Uploaded' &&
        first.attachment.id === second.attachment.id),
  )

  return {
    ...draft,
    images,
    inputId: sameAttachments(attachmentIds(draft), attachmentIds({ images }))
      ? draft.inputId
      : null,
  }
}

const sameAttachments = Array.makeEquivalence(Equivalence.String)

export const failedImage = <D extends AttachmentDraft>(
  draft: D,
  key: ImageKey,
  reason: Reason,
): D =>
  draft.images.some((image) => image.key === key)
    ? {
        ...draft,
        images: draft.images.filter((image) => image.key !== key),
        uploadError: reason,
      }
    : draft

export const removedImage = <D extends AttachmentDraft>(draft: D, key: ImageKey): D => ({
  ...draft,
  images: draft.images.filter((image) => image.key !== key),
  inputId: null,
  error: null,
  uploadError: null,
})
