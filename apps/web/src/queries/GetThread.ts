import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Cache, Effect, Layer, Option, Schema, Stream } from 'effect'
import { Query } from 'effect/ui'

import {
  ThreadWatch,
  WatchedThread,
  WorkspaceClient,
  workspaceFailure,
} from '../workspace/services/WorkspaceClient.ts'
import { GetRecentThread, RecentThreads } from './GetRecentThread.ts'

const currentDetails = (
  id: ThreadId,
  source: Stream.Stream<typeof WatchedThread.Type, WorkspaceError>,
  recent: RecentThreads['Service'],
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const previous = yield* Cache.getOption(recent, id)
      let sequence = Option.getOrNull(previous)?.sequence ?? 0

      return source.pipe(
        Stream.filter((detail) => {
          if (detail.id !== id || detail.sequence < sequence) {
            return false
          }

          sequence = detail.sequence

          return true
        }),
      )
    }),
  )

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
          : currentDetails(id, watchThread(id), recent)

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
