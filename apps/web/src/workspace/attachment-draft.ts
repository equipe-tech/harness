import {
  AttachmentRejection,
  attachmentCountLimit,
  attachmentSizeLimit,
  fileSizeLimit,
  InputAttachment,
  inputAttachmentLimit,
} from '@harness/contracts/input-attachment'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array, Equivalence, Schema } from 'effect'
import { UiSchema } from 'effect/ui'

import { isImageFile, typedImageFile } from './attachment-files.ts'
import { nextPastedTextName } from './text-paste.ts'
import type { ThreadDraft } from './thread-draft.ts'

type Reason = WorkspaceError['reason']

export const ImageKey = Schema.NonEmptyString.pipe(Schema.brand('ImageKey'))

export type ImageKey = typeof ImageKey.Type

export const PickedImage = Schema.Struct({
  key: ImageKey,
  file: Schema.instanceOf(File),
  pastedText: Schema.optionalKey(Schema.Literal(true)),
})

export type PickedImage = typeof PickedImage.Type

export const PickedImages = Schema.Array(PickedImage)

const draftFile = { key: ImageKey, file: PickedImage.fields.file }

export const DraftImage = UiSchema.TaggedEnum({
  Uploading: draftFile,
  Uploaded: { ...draftFile, attachment: InputAttachment },
})

export type DraftImage = typeof DraftImage.Type

const DraftRejection = Schema.Literals([
  'ImageNameTooLong',
  'TextTooLong',
  'FolderAttachment',
  'EmptyAttachment',
  'TooManyFiles',
  'ImageTooLarge',
])

const FileRejection = Schema.Union([AttachmentRejection, DraftRejection])

const lengthLimit = threadInputLength.toLocaleString('en-US')

export const lengthNotice = `Messages are limited to ${lengthLimit} characters. Text beyond that is not added.`

export type FileRejection = typeof FileRejection.Type

export const FileRejections = Schema.optionalKey(Schema.Array(FileRejection))

export const attachmentDraftFields = {
  images: Schema.Array(DraftImage),
  uploadErrors: Schema.Array(Schema.Union([WorkspaceError.fields.reason, DraftRejection])),
}

export const emptyAttachments = { images: [], uploadErrors: [] }

export const pickedImages = (
  files: ReadonlyArray<File>,
  pastedText = false,
): ReadonlyArray<PickedImage> =>
  files.map((file) => ({
    key: ImageKey.make(crypto.randomUUID()),
    file: typedImageFile(file),
    ...(pastedText && { pastedText: true }),
  }))

export const attachmentFailureCopy: Record<AttachmentRejection, string> = {
  InvalidAttachmentType: 'A file could not be attached. Images must be PNG, JPEG, GIF, or WebP.',
  AttachmentTooLarge: `A file exceeds the ${fileSizeLimit / 1024 ** 2} MB attachment limit.`,
  TooManyAttachments: 'Remove an image before adding more images.',
  UnknownAttachment: 'An attachment is no longer available. Attach it again.',
  ImageInputUnsupported: 'This model does not accept images.',
  QuestionAttachmentsUnsupported: 'Answer the pending question without attachments.',
}

type UploadError = Reason | FileRejection

const draftRejectionCopy = {
  FolderAttachment: 'Folders cannot be attached. Attach the files inside instead.',
  EmptyAttachment: 'An empty file cannot be attached.',
  TooManyFiles: `A message can have up to ${inputAttachmentLimit} attachments.`,
  ImageTooLarge: `An image exceeds the ${attachmentSizeLimit / 1024 ** 2} MB limit.`,
  ImageNameTooLong: 'An image name did not fit. Shorten the message or use the attachment picker.',
  TextTooLong: lengthNotice,
}

const uploadFailureCopy = (reason: UploadError) => {
  if (Schema.is(DraftRejection)(reason)) {
    return draftRejectionCopy[reason]
  }

  return Schema.is(AttachmentRejection)(reason)
    ? attachmentFailureCopy[reason]
    : 'Could not upload the attachments. Select them again to retry.'
}

export const uploadFailureText = (reasons: ReadonlyArray<UploadError>) =>
  reasons.length === 0 ? undefined : Array.dedupe(reasons.map(uploadFailureCopy)).join(' ')

type AttachmentDraft = Pick<ThreadDraft, 'images' | 'uploadErrors' | 'sending' | 'error'>

export const isUploading = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.some(DraftImage.is('Uploading'))

export const imageCount = (images: ReadonlyArray<Pick<DraftImage, 'file'>>) =>
  images.filter(({ file }) => isImageFile(file)).length

export const isFull = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.length >= inputAttachmentLimit

const hasAllImages = (draft: Pick<AttachmentDraft, 'images'>) =>
  imageCount(draft.images) >= attachmentCountLimit

export const attachmentIds = (draft: Pick<AttachmentDraft, 'images'>) =>
  draft.images.flatMap((image) => (image._tag === 'Uploaded' ? [image.attachment.id] : []))

export const limitNotice = (draft: Pick<AttachmentDraft, 'images'>) =>
  hasAllImages(draft) ? attachmentFailureCopy.TooManyAttachments : undefined

export const imageRejection = (file: File, count: number): FileRejection | undefined => {
  if (file.size > attachmentSizeLimit) {
    return 'ImageTooLarge'
  }

  return count >= attachmentCountLimit ? 'TooManyAttachments' : undefined
}

export const fileRejection = (file: File, total: number): FileRejection | undefined => {
  if (file.size === 0) {
    return 'EmptyAttachment'
  }

  if (file.size > fileSizeLimit) {
    return 'AttachmentTooLarge'
  }

  return total >= inputAttachmentLimit ? 'TooManyFiles' : undefined
}

const pickRejection = (file: File, images: ReadonlyArray<Pick<DraftImage, 'file'>>) =>
  (isImageFile(file) ? imageRejection(file, imageCount(images)) : undefined) ??
  fileRejection(file, images.length)

const namedPick = (
  { key, file, pastedText }: PickedImage,
  held: ReadonlyArray<Pick<DraftImage, 'file'>>,
) => ({
  key,
  file: pastedText
    ? new File([file], nextPastedTextName(held.map((image) => image.file.name)), {
        type: file.type,
      })
    : file,
})

export const supportedPicks = (
  picked: ReadonlyArray<PickedImage>,
  rejected: ReadonlyArray<FileRejection>,
  takesImages: boolean,
) => {
  const images = takesImages ? picked : picked.filter(({ file }) => !isImageFile(file))

  const refused: ReadonlyArray<FileRejection> =
    images.length === picked.length ? [] : ['ImageInputUnsupported']

  return { images, rejected: [...rejected, ...refused] }
}

const sameAttachments = Array.makeEquivalence(Equivalence.String)

const withImages = <D extends AttachmentDraft>(draft: D, images: ReadonlyArray<DraftImage>): D => ({
  ...draft,
  images,
  error: sameAttachments(attachmentIds(draft), attachmentIds({ images })) ? draft.error : null,
  uploadErrors: hasAllImages({ images })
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

  for (const pick of picked) {
    const held = [...draft.images, ...uploads]
    const image = namedPick(pick, held)
    const rejected = pickRejection(image.file, held)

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
