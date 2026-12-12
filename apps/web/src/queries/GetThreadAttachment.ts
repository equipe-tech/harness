import { ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Query } from 'effect/ui'

import { RecentUploads } from '../workspace/services/RecentUploads.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'
import { GetThread } from './GetThread.ts'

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
      const uploads = yield* RecentUploads

      return Effect.fnUntraced(function* (request) {
        const { id, attachmentId } = request
        const thread = yield* GetThread.peek({ id, preview: false })

        const upload =
          AsyncResult.isSuccess(thread) && !thread.waiting && thread.value.id === id
            ? yield* uploads.take(thread.value, attachmentId)
            : undefined

        const { attachment, bytes } =
          upload ??
          (yield* client.GetThreadAttachment(request).pipe(Effect.mapError(workspaceFailure)))

        return new Blob([new Uint8Array(bytes)], { type: attachment.mediaType })
      })
    }),
  ).pipe(Layer.provide(RecentUploads.layer))
}
