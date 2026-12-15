import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cache, Effect, Layer, Schema, Stream } from 'effect'
import { Query } from 'effect/ui'

import {
  ThreadWatch,
  WatchedThread,
  WorkspaceClient,
  workspaceFailure,
} from '../workspace/services/WorkspaceClient.ts'
import { GetRecentThread, RecentThreads } from './GetRecentThread.ts'

export class GetThread extends Query.StreamService<GetThread>()('workspace/GetThread', {
  args: { id: ThreadId, preview: Schema.Boolean, generation: Schema.optionalKey(Schema.Natural) },
  success: WatchedThread,
  error: WorkspaceError,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient
      const watchThread = yield* ThreadWatch
      const recent = yield* RecentThreads

      return ({ id, preview }) => {
        const source = preview
          ? Stream.fromEffect(
              client.GetThread({ id }).pipe(
                Effect.mapError(workspaceFailure),
                Effect.filterOrFail(
                  (detail) => detail.id === id,
                  () => new WorkspaceError({ reason: 'Unavailable' }),
                ),
              ),
            )
          : watchThread(id)

        return source.pipe(
          Stream.tapError(({ reason }) => {
            if (reason === 'Unauthorized') {
              return Cache.invalidateAll(recent)
            }

            return preview || reason === 'Unavailable' ? Effect.void : Cache.invalidate(recent, id)
          }),
        )
      }
    }),
  ).pipe(Layer.merge(GetRecentThread.layer), Layer.provideMerge(RecentThreads.layer))
}
