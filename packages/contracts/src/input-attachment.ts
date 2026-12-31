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

const signature = (bytes: Uint8Array, prefix: ReadonlyArray<number>, offset = 0) =>
  prefix.every((byte, index) => bytes[offset + index] === byte)

export const detectImageMediaType = (bytes: Uint8Array): ImageMediaType | undefined => {
  if (signature(bytes, [137, 80, 78, 71, 13, 10, 26, 10])) {
    return 'image/png'
  }

  if (signature(bytes, [255, 216, 255])) {
    return 'image/jpeg'
  }

  if (
    signature(bytes, [71, 73, 70, 56]) &&
    signature(bytes, [97], 5) &&
    (bytes[4] === 55 || bytes[4] === 57)
  ) {
    return 'image/gif'
  }

  if (signature(bytes, [82, 73, 70, 70]) && signature(bytes, [87, 69, 66, 80], 8)) {
    return 'image/webp'
  }

  return undefined
}

const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))

export const AttachmentId = Sha256.pipe(Schema.brand('AttachmentId'))

export type AttachmentId = typeof AttachmentId.Type

export const AttachmentName = Schema.NonEmptyString.check(
  Schema.isMaxLength(160),
  Schema.isPattern(/^[^/\\\p{Cc}]+$/u),
)

export const attachmentWithholdingNotice = (names: ReadonlyArray<string>) =>
  `The provider rejected an image, so Harness skipped ${names.length > 0 ? names.map((name) => JSON.stringify(name)).join(', ') : 'the attached files'}.`

export const InputAttachment = Schema.Struct({
  id: AttachmentId,
  name: AttachmentName,
  mediaType: ImageMediaType,
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: attachmentSizeLimit })),
  sha256: Sha256,
})

export type InputAttachment = typeof InputAttachment.Type

export const DeliveredAttachment = Schema.Struct({
  ...InputAttachment.fields,
  sequence: Schema.optionalKey(Schema.Natural),
})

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
