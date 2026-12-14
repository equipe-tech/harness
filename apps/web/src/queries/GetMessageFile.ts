import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { decodeMessageFile, MessageFilePreview } from '../workspace/message-file-preview.ts'
import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

export class GetMessageFile extends Query.Service<GetMessageFile>()('workspace/GetMessageFile', {
  args: { id: ThreadId, path: Schema.String, attempt: Schema.Natural },
  success: MessageFilePreview,
  error: WorkspaceError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ id, path }) =>
        client
          .GetMessageFile({ id, path })
          .pipe(Effect.mapError(workspaceFailure), Effect.flatMap(decodeMessageFile))
    }),
  )
}
