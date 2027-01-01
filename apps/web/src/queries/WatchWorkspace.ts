import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Option, Stream } from 'effect'
import { Query } from 'effect/ui'

import { WatchedWorkspace, WorkspaceWatch } from '../workspace/services/WorkspaceClient.ts'
import { GetInboxPreviews, previewRow } from './GetInboxPreviews.ts'
import { RecentThreads } from './GetRecentThread.ts'

const extendedResults = (
  previous: ReadonlyArray<ThreadSummary>,
  threads: ReadonlyArray<ThreadSummary>,
) => {
  const known = new Map(previous.map((thread) => [thread.id, thread.lifecycleSequence ?? 0]))

  return threads.filter(
    ({ id, alert, lifecycleSequence = 0 }) =>
      alert?.kind === 'Done' &&
      lifecycleSequence > alert.sequence &&
      lifecycleSequence > (known.get(id) ?? 0),
  )
}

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
          Stream.tap(({ preview, reconnecting }) => recent.observeWorkspace(preview, reconnecting)),
          Stream.zipWithPrevious,
          Stream.tap(([previous, { threads }]) =>
            Query.invalidate(
              ...extendedResults(Option.getOrUndefined(previous)?.threads ?? [], threads)
                .flatMap(previewRow)
                .map((row) => GetInboxPreviews.entry(row)),
            ),
          ),
          Stream.map(([, workspace]) => workspace),
          Stream.tapError(({ reason }) =>
            reason === 'Unauthorized' ? recent.close : recent.clear,
          ),
        )
    }),
  ).pipe(Layer.provide(RecentThreads.layer))
}
