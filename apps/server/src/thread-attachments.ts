import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import type { AttachmentError } from '@harness/agent-loop/attachment-store'
import { resolveInputAttachments } from '@harness/agent-loop/thread-input'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type { AttachmentId, AttachmentUpload } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, FileSystem, Layer } from 'effect'

export const attachmentRejection = ({ reason }: AttachmentError) =>
  new WorkspaceError({
    reason:
      reason === 'AttachmentStoreUnavailable'
        ? 'Unavailable'
        : reason === 'AttachmentMissing'
          ? 'NotFound'
          : reason,
  })

export const threadAttachments = (database: string, fs: FileSystem.FileSystem) => {
  const attachmentStore = AttachmentStore.sqlite(database).pipe(
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
  )

  const withAttachments = <A>(
    use: (store: AttachmentStore['Service']) => Effect.Effect<A, AttachmentError>,
  ) =>
    Effect.flatMap(AttachmentStore, use).pipe(
      Effect.provide(attachmentStore),
      Effect.mapError(attachmentRejection),
    )

  const uploadAttachment = (input: AttachmentUpload) =>
    withAttachments((store) => store.upload(input))

  const validateAttachments = (ids: ReadonlyArray<AttachmentId>, imageInput: boolean) =>
    ids.length === 0
      ? Effect.void
      : withAttachments((store) =>
          resolveInputAttachments(ids, imageInput, store).pipe(Effect.asVoid),
        )

  const getAttachment = (id: ThreadId, attachmentId: AttachmentId) =>
    Effect.gen(function* () {
      const events = yield* Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
      )

      for (const event of events) {
        if (event._tag === 'InputQueued') {
          const attachment = event.attachments.find(({ id }) => id === attachmentId)

          if (attachment) {
            const bytes = yield* withAttachments((store) => store.read(attachment))

            return { attachment, bytes }
          }
        }
      }

      return yield* new WorkspaceError({ reason: 'NotFound' })
    })

  return { uploadAttachment, validateAttachments, getAttachment }
}
