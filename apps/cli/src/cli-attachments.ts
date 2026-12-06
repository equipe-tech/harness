import { basename } from 'node:path'

import {
  AttachmentName,
  attachmentSizeLimit,
  detectImageMediaType,
} from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, FileSystem, Schema } from 'effect'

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

  if (Number(info.size) > attachmentSizeLimit) {
    return yield* new WorkspaceError({ reason: 'AttachmentTooLarge' })
  }

  const bytes = yield* fs.readFile(path).pipe(Effect.mapError(unreadable))

  return { name, mediaType: detectImageMediaType(bytes) ?? '', bytes }
})

export const uploadPaths = Effect.fnUntraced(function* (
  paths: ReadonlyArray<string>,
  imageInput: boolean,
) {
  if (paths.length === 0) {
    return []
  }

  if (!imageInput) {
    return yield* new WorkspaceError({ reason: 'ImageInputUnsupported' })
  }

  const server = yield* ServerClient
  const uploads = yield* Effect.forEach(paths, readPath)

  return yield* Effect.forEach(uploads, (upload) =>
    Effect.map(server.UploadAttachment(upload), ({ id }) => id),
  )
})
