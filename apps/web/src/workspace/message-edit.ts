import { InputId, ThreadId } from '@harness/contracts/ids'
import { InputAttachment } from '@harness/contracts/input-attachment'
import { EditThreadInput, ReplacedInput } from '@harness/contracts/thread-edit'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schedule, Schema } from 'effect'
import { Command } from 'effect/ui'

import { DraftImage, ImageKey } from './attachment-draft.ts'
import { rejectsReference } from './mention-support.ts'
import {
  requireServerSupport,
  workspaceFailure,
  WorkspaceClient,
} from './services/WorkspaceClient.ts'

export const MessageEdit = Schema.Struct({
  thread: ThreadId,
  replaces: ReplacedInput,
  status: Schema.Literals(['Asking', 'Loading', 'Failed']),
})

export type MessageEdit = typeof MessageEdit.Type

const target = { thread: ThreadId, inputId: InputId }

export const messageEditMessages = {
  RequestedEdit: target,
  ClosedEdit: {},
  ConfirmedEdit: {},
  RestoredEdit: { ...target, images: Schema.Array(DraftImage) },
  FailedEdit: target,
  CancelledEdit: { thread: ThreadId },
}

export class SendMessageEdit extends Command.Service<SendMessageEdit>()(
  'workspace/SendMessageEdit',
  { args: EditThreadInput.fields, success: InputId, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (input) =>
        requireServerSupport(client.EditThreadInput(input), (defect) =>
          rejectsReference(defect, input.mentions),
        ).pipe(
          Effect.retry({
            times: 2,
            schedule: Schedule.spaced('400 millis'),
            while: ({ reason }) => reason === 'Unavailable',
          }),
        ),
    ),
  )
}

export class LoadSentImages extends Command.Service<LoadSentImages>()('workspace/LoadSentImages', {
  args: { id: ThreadId, attachments: Schema.Array(InputAttachment) },
  success: Schema.Array(DraftImage),
  error: WorkspaceError,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ id, attachments }) =>
          Effect.forEach(
            attachments,
            (attachment) =>
              client.GetThreadAttachment({ id, attachmentId: attachment.id }).pipe(
                Effect.mapError(workspaceFailure),
                Effect.map(({ bytes }) =>
                  DraftImage.Uploaded({
                    key: ImageKey.make(crypto.randomUUID()),
                    file: new File([new Uint8Array(bytes)], attachment.name, {
                      type: attachment.mediaType,
                    }),
                    attachment,
                  }),
                ),
              ),
            { concurrency: 'unbounded' },
          ),
    ),
  )
}
