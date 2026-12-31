import {
  ThreadAlertPreview,
  ThreadAlertPreviewKey,
  threadAlertPreviewLimit,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import { Array as Arr, Effect, Schema } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

const merged = (
  replies: ReadonlyArray<ReadonlyArray<ThreadAlertPreview>>,
  failures: ReadonlyArray<WorkspaceError>,
) => {
  const refused = failures.find(({ reason }) => reason === 'Unauthorized')
  const failure = refused ?? (replies.length === 0 ? failures[0] : undefined)

  return failure ? Effect.fail(failure) : Effect.succeed(replies.flat())
}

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
          Effect.partition(
            Arr.chunksOf(keys, threadAlertPreviewLimit),
            (chunk) =>
              client
                .GetThreadAlertPreviews({ keys: chunk })
                .pipe(Effect.mapError(workspaceFailure)),
            { concurrency: 4 },
          ).pipe(Effect.flatMap(([replies, failures]) => merged(replies, failures))),
    ),
  )
}
