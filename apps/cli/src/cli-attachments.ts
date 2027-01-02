import { basename } from 'node:path'

import {
  AttachmentName,
  attachmentSizeLimit,
  detectImageMediaType,
  fileAttachmentsHeader,
  fileSizeLimit,
} from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, FileSystem, Option, Schema } from 'effect'
import { Mime } from 'effect/http'

import { ServerClient } from './server-client.ts'
import { terminalInline } from './terminal-inline.ts'
import { CommandError } from './terminal-output.ts'

const readPath = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem

  const unreadable = () =>
    new CommandError({ message: `Could not read attachment ${terminalInline(path)}.` })

  const name = yield* Schema.decodeUnknownEffect(AttachmentName)(basename(path)).pipe(
    Effect.mapError(
      () =>
        new CommandError({
          message: `Invalid attachment file name ${terminalInline(basename(path))}.`,
        }),
    ),
  )

  const info = yield* fs.stat(path).pipe(Effect.mapError(unreadable))

  if (info.type !== 'File') {
    return yield* unreadable()
  }

  if (Number(info.size) > fileSizeLimit) {
    return yield* new WorkspaceError({ reason: 'AttachmentTooLarge' })
  }

  const bytes = yield* fs.readFile(path).pipe(Effect.mapError(unreadable))

  const image = detectImageMediaType(bytes)

  if (image !== undefined && bytes.length > attachmentSizeLimit) {
    return yield* new WorkspaceError({ reason: 'AttachmentTooLarge' })
  }

  const mediaType = image ?? Option.getOrElse(Mime.getType(name), () => 'application/octet-stream')

  return { name, mediaType, bytes, isImage: image !== undefined }
})

export const uploadPaths = Effect.fnUntraced(function* (
  paths: ReadonlyArray<string>,
  imageInput: boolean,
) {
  if (paths.length === 0) {
    return []
  }

  const server = yield* ServerClient
  const uploads = yield* Effect.forEach(paths, readPath)

  if (!imageInput && uploads.some(({ isImage }) => isImage)) {
    return yield* new WorkspaceError({ reason: 'ImageInputUnsupported' })
  }

  return yield* Effect.forEach(uploads, ({ isImage: _, ...upload }) =>
    Effect.map(
      server.UploadAttachment(upload, { headers: { [fileAttachmentsHeader]: '1' } }),
      ({ id }) => id,
    ),
  )
})
