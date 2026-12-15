import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Cache, Context, Effect, Layer, Option, Schema } from 'effect'
import { Query } from 'effect/ui'

export const BrowserAccessSignal = Context.Reference<AbortSignal | undefined>(
  'workspace/BrowserAccessSignal',
  { defaultValue: () => undefined },
)

const makeRecentThreads = Effect.gen(function* () {
  const signal = yield* BrowserAccessSignal

  let cache: Cache.Cache<ThreadId, ThreadDetail | null> | undefined = yield* Cache.make<
    ThreadId,
    ThreadDetail | null
  >({
    capacity: 12,
    timeToLive: '30 minutes',
    lookup: () => Effect.succeed(null),
  })

  const close = () => {
    cache = undefined
  }

  if (signal?.aborted) {
    close()
  } else {
    signal?.addEventListener('abort', close, { once: true })
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      signal?.removeEventListener('abort', close)

      close()
    }),
  )

  return {
    retain: (detail: ThreadDetail) =>
      Effect.suspend(() => (cache ? Cache.set(cache, detail.id, detail) : Effect.void)),
    get: (id: ThreadId) =>
      Effect.suspend(() =>
        cache ? Effect.map(Cache.getOption(cache, id), Option.getOrNull) : Effect.succeed(null),
      ),
    forget: (id: ThreadId) =>
      Effect.suspend(() => (cache ? Cache.invalidate(cache, id) : Effect.void)),
    clear: Effect.suspend(() => (cache ? Cache.invalidateAll(cache) : Effect.void)),
    close: Effect.sync(close),
  }
})

export class RecentThreads extends Context.Service<
  RecentThreads,
  Effect.Success<typeof makeRecentThreads>
>()('workspace/RecentThreads') {
  static readonly layer = Layer.effect(this, makeRecentThreads)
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
          recent.get(id),
    ),
  )
}
