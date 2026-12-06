import { basename } from 'node:path'

import { AttachmentError, AttachmentStore } from '@harness/agent-loop/attachment-store'
import { ModelProvider } from '@harness/agent-loop/model-provider'
import { validateInputAttachments } from '@harness/agent-loop/thread-input'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import {
  AttachmentName,
  attachmentSizeLimit,
  detectImageMediaType,
} from '@harness/contracts/input-attachment'
import { Data, Effect, FileSystem, Schema } from 'effect'

import { terminalInline } from './terminal-inline.ts'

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
    new AttachmentPathError({ message: `Could not read attachment ${terminalInline(path)}.` })

  const name = yield* Schema.decodeUnknownEffect(AttachmentName)(basename(path)).pipe(
    Effect.mapError(
      () =>
        new AttachmentPathError({
          message: `Invalid attachment file name ${terminalInline(basename(path))}.`,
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

  const bytes = yield* fs.readFile(path).pipe(Effect.mapError(unreadable))

  const attachment = yield* store.upload({
    name,
    mediaType: detectImageMediaType(bytes) ?? '',
    bytes,
  })

  return attachment.id
})

export const uploadPaths = Effect.fnUntraced(function* (
  database: string,
  model: string,
  paths: ReadonlyArray<string>,
  threadId?: ThreadId,
) {
  if (paths.length === 0) {
    return []
  }

  if (threadId !== undefined) {
    const history = yield* ThreadStore.use((store) => store.read(threadId)).pipe(
      Effect.provide(ThreadStore.sqlite(database)),
    )

    if (projectPendingQuestion(history)) {
      return yield* new AttachmentError({ reason: 'QuestionAttachmentsUnsupported' })
    }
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
