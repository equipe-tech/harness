import type { MessageFile } from '@harness/contracts/message-file'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'

const fields = { file: Schema.instanceOf(File), canReveal: Schema.optionalKey(Schema.Boolean) }

export const MessageFilePreview = Schema.TaggedUnion({
  Image: fields,
  Video: fields,
  Audio: fields,
  Pdf: fields,
  Html: { ...fields, text: Schema.String },
  Text: { ...fields, text: Schema.String },
  Unsupported: fields,
})

export type MessageFilePreview = typeof MessageFilePreview.Type

const rasterTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/apng',
  'image/x-icon',
  'image/vnd.microsoft.icon',
])

export const filePreview = (
  name: string,
  type: string,
  bytes: Uint8Array<ArrayBuffer>,
): MessageFilePreview => {
  if (rasterTypes.has(type)) {
    return { _tag: 'Image', file: new File([bytes], name, { type }) }
  }

  if (/^video\/(?:mp4|webm|ogg|quicktime|x-m4v)$/u.test(type)) {
    return { _tag: 'Video', file: new File([bytes], name, { type }) }
  }

  if (/^audio\/(?:mpeg|mp4|x-m4a|aac|wav|x-wav|wave|ogg|webm|flac|x-flac)$/u.test(type)) {
    return { _tag: 'Audio', file: new File([bytes], name, { type }) }
  }

  if (type === 'application/pdf') {
    return { _tag: 'Pdf', file: new File([bytes], name, { type }) }
  }

  const download = new File([bytes], name, { type: 'application/octet-stream' })

  const decoded = Result.try(() => new TextDecoder('utf-8', { fatal: true }).decode(bytes))

  if (Result.isFailure(decoded) || decoded.success.includes('\0')) {
    return { _tag: 'Unsupported', file: download }
  }

  const text = decoded.success.replaceAll(/\r\n?/gu, '\n')

  return type === 'text/html'
    ? { _tag: 'Html', file: download, text }
    : { _tag: 'Text', file: download, text }
}

export const decodeMessageFile = ({
  name,
  mediaType,
  base64,
  canReveal = true,
}: MessageFile): Effect.Effect<MessageFilePreview, WorkspaceError> => {
  const bytes = Base64.decode(base64)
  const type = mediaType.split(';', 1)[0]?.trim().toLowerCase() ?? ''

  return Result.isSuccess(bytes)
    ? Effect.succeed({ ...filePreview(name, type, new Uint8Array(bytes.success)), canReveal })
    : Effect.fail(new WorkspaceError({ reason: 'InvalidInput' }))
}
