import {
  ThreadAlertPreview,
  ThreadAlertPreviewKey,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

const requestSize = 16

export class GetInboxPreviews extends Query.Service<GetInboxPreviews>()(
  'workspace/GetInboxPreviews',
  {
    args: { keys: Schema.Array(ThreadAlertPreviewKey) },
    success: Schema.Array(ThreadAlertPreview),
    error: WorkspaceError,
    staleTime: '1 minute',
    idleTimeToLive: '1 minute',
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkspaceClient,
      (client) =>
        ({ keys }) =>
          Effect.forEach(
            Arr.chunksOf(keys, requestSize),
            (chunk) => client.GetThreadAlertPreviews({ keys: chunk }),
            { concurrency: 4 },
          ).pipe(
            Effect.map((rows) => rows.flat()),
            Effect.mapError(workspaceFailure),
          ),
    ),
  )
}
