import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Stream } from 'effect'
import { Query } from 'effect/ui'

import { WatchedWorkspace } from '../workspace/services/thread-frames.ts'
import { WorkspaceWatch } from '../workspace/services/WorkspaceClient.ts'
import { RecentThreads } from './GetRecentThread.ts'

export class WatchWorkspace extends Query.StreamService<WatchWorkspace>()(
  'workspace/WatchWorkspace',
  { success: WatchedWorkspace, error: WorkspaceError },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const stream = yield* WorkspaceWatch
      const recent = yield* RecentThreads

      return () =>
        stream.pipe(
          Stream.tap(({ preview }) => (preview ? recent.clear : Effect.void)),
          Stream.tapError(({ reason }) =>
            reason === 'Unauthorized' ? recent.close : recent.clear,
          ),
        )
    }),
  ).pipe(Layer.provide(RecentThreads.layer))
}
