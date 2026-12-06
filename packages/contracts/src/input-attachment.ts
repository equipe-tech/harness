import { Effect, Schema } from 'effect'

export const attachmentSizeLimit = 5 * 1024 * 1024
export const attachmentCountLimit = 4

export const ImageMediaType = Schema.Literals([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
])

export type ImageMediaType = typeof ImageMediaType.Type

const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))

export const AttachmentId = Sha256.pipe(Schema.brand('AttachmentId'))

export type AttachmentId = typeof AttachmentId.Type

export const AttachmentName = Schema.NonEmptyString.check(
  Schema.isMaxLength(160),
  Schema.isPattern(/^[^/\\\p{Cc}]+$/u),
)

export const InputAttachment = Schema.Struct({
  id: AttachmentId,
  name: AttachmentName,
  mediaType: ImageMediaType,
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: attachmentSizeLimit })),
  sha256: Sha256,
})

export type InputAttachment = typeof InputAttachment.Type

export const InputAttachments = Schema.Array(InputAttachment).pipe(
  Schema.withDecodingDefaultKey(Effect.succeed([])),
)

export const AttachmentUpload = Schema.Struct({
  name: AttachmentName,
  mediaType: Schema.String,
  bytes: Schema.Uint8ArrayFromBase64,
})

export type AttachmentUpload = typeof AttachmentUpload.Type

export const AttachmentContent = Schema.Struct({
  attachment: InputAttachment,
  bytes: AttachmentUpload.fields.bytes,
})

export const AttachmentRejection = Schema.Literals([
  'InvalidAttachmentType',
  'AttachmentTooLarge',
  'TooManyAttachments',
  'UnknownAttachment',
  'ImageInputUnsupported',
  'QuestionAttachmentsUnsupported',
])

export type AttachmentRejection = typeof AttachmentRejection.Type
