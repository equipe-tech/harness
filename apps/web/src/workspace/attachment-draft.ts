import {
  AttachmentRejection,
  attachmentCountLimit,
  attachmentSizeLimit,
  ImageMediaType,
  InputAttachment,
} from '@harness/contracts/input-attachment'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array, Equivalence, Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import type { ThreadDraft } from './thread-draft.ts'

type Reason = WorkspaceError['reason']

export const ImageKey = Schema.NonEmptyString.pipe(Schema.brand('ImageKey'))

export type ImageKey = typeof ImageKey.Type

export const PickedImage = Schema.Struct({
  key: ImageKey,
  file: Schema.instanceOf(File),
  attachment: Schema.optionalKey(InputAttachment),
})

export type PickedImage = typeof PickedImage.Type

export const PickedImages = Schema.Array(PickedImage)

export const DraftImage = UiSchema.TaggedEnum({
  Uploading: PickedImage.fields,
  Uploaded: { ...PickedImage.fields, attachment: InputAttachment },
})

export type DraftImage = typeof DraftImage.Type

export const restoredImage = (attachment: InputAttachment) =>
  DraftImage.Uploaded({
    key: ImageKey.make(attachment.id),
    file: new File([], attachment.name, { type: attachment.mediaType }),
    attachment,
  })

export const hasPreview = (file: File) => file.size > 0

const noRoom = Schema.Literals(['ImageNameTooLong', 'TextTooLong'])
const FileRejection = Schema.Union([AttachmentRejection, noRoom])

const lengthLimit = threadInputLength.toLocaleString('en-US')

export const lengthNotice = `Messages are limited to ${lengthLimit} characters. Text beyond that is not added.`

export type FileRejection = typeof FileRejection.Type

export const FileRejections = Schema.optionalKey(Schema.Array(FileRejection))

export const attachmentDraftFields = {
  images: Schema.Array(DraftImage),
  uploadErrors: Schema.Array(Schema.Union([WorkspaceError.fields.reason, noRoom])),
}

export const emptyAttachments = { images: [], uploadErrors: [] }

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

type UploadError = Reason | FileRejection

const roomCopy = {
  ImageNameTooLong: 'An image name did not fit. Shorten the message or use the attachment picker.',
  TextTooLong: lengthNotice,
}

const uploadFailureCopy = (reason: UploadError) => {
  if (Schema.is(noRoom)(reason)) {
    return roomCopy[reason]
  }

  return Schema.is(AttachmentRejection)(reason)
    ? attachmentFailureCopy[reason]
    : 'Could not upload the images. Select them again to retry.'
}

export const uploadFailureText = (reasons: ReadonlyArray<UploadError>) =>
  reasons.length === 0 ? undefined : Array.dedupe(reasons.map(uploadFailureCopy)).join(' ')

type AttachmentDraft = Pick<ThreadDraft, 'images' | 'uploadErrors' | 'sending' | 'error'>

export const isUploading = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.some(DraftImage.is('Uploading'))

export const isFull = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.length >= attachmentCountLimit

export const attachmentIds = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.flatMap((image) => (image._tag === 'Uploaded' ? [image.attachment.id] : []))

export const limitNotice = (draft: Pick<AttachmentDraft, 'images'>) =>
  isFull(draft) ? attachmentFailureCopy.TooManyAttachments : undefined

export const imageRejection = (file: File, count: number): AttachmentRejection | undefined => {
  if (file.type !== '' && !Schema.is(ImageMediaType)(file.type)) {
    return 'InvalidAttachmentType'
  }

  if (file.size > attachmentSizeLimit) {
    return 'AttachmentTooLarge'
  }

  return count >= attachmentCountLimit ? 'TooManyAttachments' : undefined
}

const sameAttachments = Array.makeEquivalence(Equivalence.String)

const withImages = <D extends AttachmentDraft>(draft: D, images: ReadonlyArray<DraftImage>): D => ({
  ...draft,
  images,
  error: sameAttachments(attachmentIds(draft), attachmentIds({ images })) ? draft.error : null,
  uploadErrors: isFull({ images })
    ? draft.uploadErrors
    : draft.uploadErrors.filter((reason) => reason !== 'TooManyAttachments'),
})

export const addedImages = <D extends AttachmentDraft>(
  draft: D,
  picked: ReadonlyArray<PickedImage>,
  rejectedFiles: ReadonlyArray<FileRejection> = [],
) => {
  if (draft.sending || (picked.length === 0 && rejectedFiles.length === 0)) {
    return { draft, uploads: [] }
  }

  const uploads: Array<PickedImage> = []
  const rejections = [...rejectedFiles]

  for (const image of picked) {
    const rejected = imageRejection(image.file, draft.images.length + uploads.length)

    if (rejected === undefined) {
      uploads.push(image)
    } else {
      rejections.push(rejected)
    }
  }

  const added = withImages(draft, [...draft.images, ...uploads.map(DraftImage.Uploading)])
  const earlier = isUploading(draft) ? added.uploadErrors : []

  return {
    draft: { ...added, uploadErrors: Array.dedupe([...earlier, ...rejections]) },
    uploads,
  }
}

export const uploadedImage = <D extends AttachmentDraft>(
  draft: D,
  key: ImageKey,
  attachment: InputAttachment,
): D =>
  draft.images.some((image) => image.key === key)
    ? withImages(
        draft,
        Array.dedupeWith(
          draft.images.map((image) =>
            image.key === key ? DraftImage.Uploaded({ key, file: image.file, attachment }) : image,
          ),
          (first, second) =>
            first.key === second.key ||
            (first._tag === 'Uploaded' &&
              second._tag === 'Uploaded' &&
              first.attachment.id === second.attachment.id),
        ),
      )
    : draft

export const removedImage = <D extends AttachmentDraft>(draft: D, key: ImageKey): D =>
  withImages(
    draft,
    draft.images.filter((image) => image.key !== key),
  )

export const failedImage = <D extends AttachmentDraft>(
  draft: D,
  key: ImageKey,
  reason: Reason,
): D => {
  if (!draft.images.some((image) => image.key === key)) {
    return draft
  }

  const failed = removedImage(draft, key)

  return { ...failed, uploadErrors: Array.dedupe([...failed.uploadErrors, reason]) }
}
