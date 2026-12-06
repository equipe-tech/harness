import { basename } from 'node:path'

import {
  AttachmentError,
  AttachmentStore,
  detectImageMediaType,
} from '@harness/agent-loop/attachment-store'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { validateInputAttachments } from '@harness/agent-loop/thread-input'
import { AttachmentName, attachmentSizeLimit } from '@harness/contracts/input-attachment'
import { Data, Effect, FileSystem, Option, Schema } from 'effect'

export class AttachmentPathError extends Data.TaggedError('AttachmentPathError')<{
  readonly message: string
}> {}

export const attachmentErrorMessage = ({ reason }: AttachmentError) => {
  switch (reason) {
    case 'InvalidAttachmentType':
      return 'Attach a PNG, JPEG, GIF, or WebP image.'
    case 'AttachmentTooLarge':
      return 'An image exceeds the 5 MiB attachment limit.'
    case 'TooManyAttachments':
      return 'Too many attachments for one input.'
    case 'ImageInputUnsupported':
      return 'The selected model does not support image input.'
    case 'QuestionAttachmentsUnsupported':
      return 'Answer the pending question without attachments.'
    case 'UnknownAttachment':
    case 'AttachmentMissing':
    case 'AttachmentStoreUnavailable':
      return 'Could not access the attachment store.'
  }
}

const uploadPath = Effect.fnUntraced(function* (store: AttachmentStore['Service'], path: string) {
  const fs = yield* FileSystem.FileSystem

  const unreadable = () =>
    new AttachmentPathError({ message: `Could not read attachment ${JSON.stringify(path)}.` })

  const name = yield* Schema.decodeUnknownEffect(AttachmentName)(basename(path)).pipe(
    Effect.mapError(
      () =>
        new AttachmentPathError({
          message: `Invalid attachment file name ${JSON.stringify(basename(path))}.`,
        }),
    ),
  )

  const info = yield* fs.stat(path).pipe(Effect.mapError(unreadable))

  if (info.type !== 'File') {
    return yield* unreadable()
  }

  if (Number(info.size) > attachmentSizeLimit) {
    return yield* new AttachmentError({ reason: 'AttachmentTooLarge' })
  }

  const file = yield* fs.open(path).pipe(Effect.mapError(unreadable))
  const data = yield* file.readAlloc(attachmentSizeLimit + 1).pipe(Effect.mapError(unreadable))
  const bytes = Option.getOrElse(data, () => new Uint8Array(0))

  const attachment = yield* store.upload({
    name,
    mediaType: detectImageMediaType(bytes) ?? '',
    bytes,
  })

  return attachment.id
}, Effect.scoped)

export const uploadPaths = Effect.fnUntraced(function* (
  database: string,
  model: string,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) {
    return []
  }

  const { models } = yield* ModelProvider

  yield* validateInputAttachments(
    paths.length,
    models.some(({ id, imageInput }) => id === model && imageInput),
  )

  return yield* AttachmentStore.use((store) =>
    Effect.forEach(paths, (path) => uploadPath(store, path)),
  ).pipe(Effect.provide(AttachmentStore.sqlite(database)))
})
