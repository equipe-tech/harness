import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import type { AttachmentError } from '@harness/agent-loop/attachment-store'
import { resolveInputAttachments } from '@harness/agent-loop/thread-input'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { ThreadId } from '@harness/contracts/ids'
import type {
  AttachmentId,
  AttachmentUpload,
  InputAttachment,
} from '@harness/contracts/input-attachment'
import type { ThreadEvent } from '@harness/contracts/thread-event'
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

const attachmentAccess = (database: string, fs: FileSystem.FileSystem) => {
  const attachmentStore = AttachmentStore.sqlite(database).pipe(
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
  )

  return <A>(use: (store: AttachmentStore['Service']) => Effect.Effect<A, AttachmentError>) =>
    Effect.flatMap(AttachmentStore, use).pipe(
      Effect.provide(attachmentStore),
      Effect.mapError(attachmentRejection),
    )
}

export const threadAttachments = (database: string, fs: FileSystem.FileSystem) => {
  const withAttachments = attachmentAccess(database, fs)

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

export const queuedAttachment = (
  events: ReadonlyArray<ThreadEvent>,
  attachmentId: AttachmentId,
): InputAttachment | undefined => {
  for (const event of events) {
    const attachment =
      event._tag === 'InputQueued'
        ? event.attachments.find(({ id }) => id === attachmentId)
        : undefined

    if (attachment !== undefined) {
      return attachment
    }
  }

  return undefined
}

export const readThreadAttachment = (database: string, fs: FileSystem.FileSystem) => {
  const withAttachments = attachmentAccess(database, fs)

  return (id: ThreadId, attachmentId: AttachmentId) =>
    Effect.gen(function* () {
      const events = yield* Effect.flatMap(ThreadStore, (store) => store.read(id)).pipe(
        Effect.provide(ThreadStore.sqlite(database)),
        Effect.mapError(() => new WorkspaceError({ reason: 'Unavailable' })),
      )

      const attachment = queuedAttachment(events, attachmentId)

      if (attachment === undefined) {
        return yield* new WorkspaceError({ reason: 'NotFound' })
      }

      const bytes = yield* withAttachments((store) => store.read(attachment))

      return { attachment, bytes }
    })
}
