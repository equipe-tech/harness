import {
  ThreadAlertPreview,
  ThreadAlertPreviewKey,
  threadAlertPreviewLimit,
  WorkspaceError,
} from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Request, RequestResolver, Schema, Semaphore } from 'effect'
import { Query } from 'effect/ui'

import { WorkspaceClient, workspaceFailure } from '../workspace/services/WorkspaceClient.ts'

interface PreviewRequest extends Request.Request<
  ReadonlyArray<ThreadAlertPreview>,
  WorkspaceError
> {
  readonly _tag: 'PreviewRequest'
  readonly key: ThreadAlertPreviewKey
}

const PreviewRequest = Request.tagged<PreviewRequest>('PreviewRequest')

export const previewRow = ({ id, alert }: ThreadSummary) =>
  alert && alert.kind !== 'Failed'
    ? [{ keys: [{ id, kind: alert.kind, sequence: alert.sequence }] }]
    : []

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
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const requests = yield* Semaphore.make(4)

      const resolver = RequestResolver.fromEffectTagged<PreviewRequest>()({
        PreviewRequest: (entries) => {
          const keys = entries.map(({ request }) => request.key)

          return client.GetThreadAlertPreviews({ keys }).pipe(
            Effect.mapError(workspaceFailure),
            Effect.map((rows) =>
              keys.map(({ id, sequence }) =>
                rows.filter((row) => row.id === id && row.sequence === sequence),
              ),
            ),
            (read) => requests.withPermit(read),
          )
        },
      }).pipe(RequestResolver.batchN(threadAlertPreviewLimit))

      return ({ keys }) =>
        Effect.partition(keys, (key) => Effect.request(PreviewRequest({ key }), resolver), {
          concurrency: 'unbounded',
        }).pipe(Effect.flatMap(([replies, failures]) => merged(replies, failures)))
    }),
  )
}
