import { ThreadId } from '@harness/contracts/ids'
import { threadRequestsHeader, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema, Stream } from 'effect'
import { Query } from 'effect/ui'

import { OpeningThread, WatchedThread } from '../workspace/services/thread-frames.ts'
import {
  ThreadWatch,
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
              client.GetThread({ id }, { headers: { [threadRequestsHeader]: '1' } }).pipe(
                Effect.mapError(workspaceFailure),
                Effect.filterOrFail(
                  (detail) => detail.id === id,
                  () => new WorkspaceError({ reason: 'Unavailable' }),
                ),
              ),
            )
          : watchThread(id).pipe(Stream.provideService(OpeningThread, recent.open))

        return source.pipe(
          Stream.tapError(({ reason }) => {
            if (reason === 'Unauthorized') {
              return recent.close
            }

            return preview || reason === 'Unavailable' ? Effect.void : recent.forget(id)
          }),
        )
      }
    }),
  ).pipe(Layer.merge(GetRecentThread.layer), Layer.provideMerge(RecentThreads.layer))
}
