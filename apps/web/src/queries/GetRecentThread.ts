import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Cache, Context, Effect, Layer, Option, Schema } from 'effect'
import { Query } from 'effect/ui'

export class RecentThreads extends Context.Service<
  RecentThreads,
  Cache.Cache<ThreadId, ThreadDetail | null>
>()('workspace/RecentThreads') {
  static readonly layer = Layer.effect(
    this,
    Cache.make<ThreadId, ThreadDetail | null>({
      capacity: 12,
      timeToLive: '30 minutes',
      lookup: () => Effect.succeed(null),
    }),
  )
}

export class GetRecentThread extends Query.Service<GetRecentThread>()('workspace/GetRecentThread', {
  args: { id: ThreadId, navigation: Schema.Natural },
  success: Schema.NullOr(ThreadDetail),
  staleTime: 'Infinity',
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      RecentThreads,
      (recent) =>
        ({ id }) =>
          Cache.getOption(recent, id).pipe(Effect.map(Option.getOrNull)),
    ),
  )
}
