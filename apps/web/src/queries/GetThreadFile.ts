import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { filePreview, MessageFilePreview } from '../workspace/message-file-preview.ts'
import { workspaceCall } from '../workspace/services/WorkspaceClient.ts'

export class GetThreadFile extends Query.Service<GetThreadFile>()('workspace/GetThreadFile', {
  args: { id: ThreadId, attachmentId: AttachmentId, attempt: Schema.Natural },
  success: MessageFilePreview,
  error: WorkspaceError,
  staleTime: 'Infinity',
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    workspaceCall(
      (client) =>
        ({ id, attachmentId }) =>
          client
            .GetThreadAttachment({ id, attachmentId })
            .pipe(
              Effect.map(({ attachment: { name, mediaType }, bytes }) =>
                filePreview(name, mediaType, new Uint8Array(bytes)),
              ),
            ),
    ),
  )
}
