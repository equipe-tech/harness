import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import type { AttachmentError } from '@harness/agent-loop/attachment-store'
import { resolveSubmission } from '@harness/agent-loop/thread-input'
import type { InvalidMentions, Submission } from '@harness/agent-loop/thread-input'
import type { AttachmentUpload } from '@harness/contracts/input-attachment'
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

const submissionRejection = (error: AttachmentError | InvalidMentions) =>
  error._tag === 'InvalidMentions'
    ? new WorkspaceError({ reason: 'InvalidInput' })
    : attachmentRejection(error)

const savedAttachments = (database: string, fs: FileSystem.FileSystem) =>
  AttachmentStore.sqlite(database).pipe(Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)))

export const withAttachments = <A, E, R>(
  database: string,
  fs: FileSystem.FileSystem,
  use: (store: AttachmentStore['Service']) => Effect.Effect<A, E, R>,
) => Effect.flatMap(AttachmentStore, use).pipe(Effect.provide(savedAttachments(database, fs)))

export const threadAttachments = (database: string, fs: FileSystem.FileSystem) => {
  const attachmentStore = savedAttachments(database, fs)

  const uploadAttachment = (input: AttachmentUpload) =>
    Effect.flatMap(AttachmentStore, (store) => store.upload(input)).pipe(
      Effect.provide(attachmentStore),
      Effect.mapError(attachmentRejection),
    )

  const validateSubmission = (submission: Submission, imageInput: boolean) =>
    submission.attachmentIds.length === 0 && submission.mentions.length === 0
      ? Effect.void
      : Effect.flatMap(AttachmentStore, (store) =>
          resolveSubmission(submission, imageInput, store, []),
        ).pipe(Effect.provide(attachmentStore), Effect.mapError(submissionRejection), Effect.asVoid)

  return { uploadAttachment, validateSubmission }
}
