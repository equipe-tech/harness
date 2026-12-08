import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import type { AttachmentError } from '@harness/agent-loop/attachment-store'
import { resolveInputAttachments } from '@harness/agent-loop/thread-input'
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

  return { uploadAttachment, validateAttachments }
}
