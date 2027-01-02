import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { Query } from 'effect/ui'

import { EnvironmentProjection } from '../workspace/services/EnvironmentProjection.ts'
import { WatchedWorkspace, WorkspaceWatch } from '../workspace/services/WorkspaceClient.ts'
import { RecentThreads } from './GetRecentThread.ts'

export class WatchWorkspace extends Query.StreamService<WatchWorkspace>()(
  'workspace/WatchWorkspace',
  { success: WatchedWorkspace, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const stream = yield* WorkspaceWatch
      const projection = yield* EnvironmentProjection
      const recent = yield* RecentThreads

      return () =>
        stream.pipe(
          Stream.tap((value) => recent.observeWorkspace(value.preview, value.reconnecting)),
          Stream.flatMap((value) =>
            Stream.concat(
              Stream.succeed(value),
              Stream.drain(Stream.fromEffect(Effect.sync(() => projection?.workspace(value)))),
            ),
          ),
          Stream.tapError(({ reason }) =>
            reason === 'Unauthorized' ? recent.close : recent.clear,
          ),
        )
    }),
  ).pipe(Layer.provide(RecentThreads.layer))
}
