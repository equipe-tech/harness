import { InputId, ThreadId } from '@harness/contracts/ids'
import { InputAttachment } from '@harness/contracts/input-attachment'
import { ChangeQueuedMessage, QueueOutcome } from '@harness/contracts/message-queue'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Command } from 'effect/ui'

import { ImageKey } from './attachment-draft.ts'
import { LoadedImage, QueueResult } from './queue-edit.ts'
import {
  requireServerSupport,
  workspaceFailure,
  WorkspaceClient,
} from './services/WorkspaceClient.ts'

export class ChangeQueue extends Command.Service<ChangeQueue>()('workspace/ChangeQueue', {
  args: ChangeQueuedMessage.fields,
  success: QueueOutcome,
  error: WorkspaceError,
  mode: 'queue',
  group: ['id'],
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) => (request) => requireServerSupport(client.ChangeQueuedMessage(request)),
    ),
  )
}

export class LoadQueuedImages extends Command.Service<LoadQueuedImages>()(
  'workspace/LoadQueuedImages',
  {
    args: { id: ThreadId, attachments: Schema.Array(InputAttachment) },
    success: Schema.Array(LoadedImage),
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ id, attachments }) =>
          Effect.forEach(
            attachments,
            (attachment) =>
              Effect.map(
                client.GetThreadAttachment({ id, attachmentId: attachment.id }),
                ({ bytes }) => ({
                  key: ImageKey.make(crypto.randomUUID()),
                  file: new File([new Uint8Array(bytes)], attachment.name, {
                    type: attachment.mediaType,
                  }),
                  attachment,
                }),
              ),
            { concurrency: 4 },
          ).pipe(Effect.mapError(workspaceFailure)),
    ),
  )
}

export const queueMessages = {
  RequestedQueueChange: ChangeQueuedMessage.fields,
  SettledQueueChange: { id: ThreadId, result: QueueResult },
  RequestedQueueEdit: { id: ThreadId, item: InputId },
  LoadedQueueEdit: {
    id: ThreadId,
    item: InputId,
    version: InputId,
    images: Schema.Array(LoadedImage),
  },
  CancelledQueueEdit: { id: ThreadId },
  SettledQueueEdit: { id: ThreadId, inputId: InputId, result: QueueResult },
  LeftQueue: { id: ThreadId, item: InputId },
  ToggledQueue: { id: ThreadId },
}
