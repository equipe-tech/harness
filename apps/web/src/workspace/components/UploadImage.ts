import { AttachmentName, InputAttachment } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'
import { HtmlFiles } from 'effect/ui/html'

import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'

export class UploadImage extends Command.Service<UploadImage>()('workspace/UploadImage', {
  args: { file: Schema.instanceOf(File) },
  success: InputAttachment,
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const scope = yield* Effect.scope
      const uploads = new WeakMap<File, Effect.Effect<InputAttachment, WorkspaceError>>()

      const upload = Effect.fnUntraced(function* (file: File) {
        const name = yield* Schema.decodeUnknownEffect(AttachmentName)(file.name).pipe(
          Effect.mapError(() => new WorkspaceError({ reason: 'InvalidInput' })),
        )

        const bytes = yield* HtmlFiles.readAsBytes(file).pipe(Effect.mapError(workspaceFailure))

        return yield* client
          .UploadAttachment({ name, mediaType: file.type, bytes })
          .pipe(Effect.mapError(workspaceFailure))
      })

      return Effect.fnUntraced(function* ({ file }) {
        if (file.size === 0) {
          return yield* new WorkspaceError({ reason: 'InvalidAttachmentType' })
        }

        const existing = uploads.get(file)

        if (existing !== undefined) {
          return yield* existing
        }

        const result = yield* upload(file).pipe(
          Effect.onError(() => Effect.sync(() => uploads.delete(file))),
          Effect.cached,
        )

        uploads.set(file, result)

        yield* Effect.forkIn(result, scope, { startImmediately: true })

        return yield* result
      })
    }),
  )
}
