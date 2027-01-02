import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import type { AttachmentError } from '@harness/agent-loop/attachment-store'
import { resolveSubmission } from '@harness/agent-loop/thread-input'
import type { InvalidMentions, Submission } from '@harness/agent-loop/thread-input'
import {
  attachmentSizeLimit,
  fileAttachmentsHeader,
  ImageMediaType,
  storedMediaType,
} from '@harness/contracts/input-attachment'
import type { AttachmentUpload } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, FileSystem, Layer, Schema } from 'effect'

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

const isImageType = Schema.is(ImageMediaType)

export const unsupportedUpload = (
  headers: Readonly<Record<string, string | undefined>>,
  { mediaType, bytes }: AttachmentUpload,
) => {
  if (headers[fileAttachmentsHeader] === '1') {
    return undefined
  }

  if (bytes.length > attachmentSizeLimit) {
    return new WorkspaceError({ reason: 'AttachmentTooLarge' })
  }

  return isImageType(storedMediaType(mediaType, bytes))
    ? undefined
    : new WorkspaceError({ reason: 'InvalidAttachmentType' })
}

export const threadAttachments = (database: string, fs: FileSystem.FileSystem) => {
  const attachmentStore = AttachmentStore.sqlite(database).pipe(
    Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
  )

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
