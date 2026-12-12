import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetThreadAttachment extends Query.Service<GetThreadAttachment>()(
  'workspace/GetThreadAttachment',
  {
    args: { id: ThreadId, attachmentId: AttachmentId },
    success: Schema.instanceOf(Blob),
    error: WorkspaceError,
    staleTime: 'Infinity',
    idleTimeToLive: '30 seconds',
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return (request) =>
        client.GetThreadAttachment(request).pipe(
          Effect.map(
            ({ attachment, bytes }) =>
              new Blob([new Uint8Array(bytes)], { type: attachment.mediaType }),
          ),
          Effect.mapError(workspaceFailure),
        )
    }),
  )
}
