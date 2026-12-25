import { ThreadId } from '@harness/contracts/ids'
import { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Cache, Context, Effect, Layer, Option, Schema, Stream, SubscriptionRef } from 'effect'
import { Query } from 'effect/ui'

export const BrowserAccessSignal = Context.Reference<AbortSignal | undefined>(
  'workspace/BrowserAccessSignal',
  { defaultValue: () => undefined },
)

const openingDelay = '300 millis'

const snapshots = (capacity: number) =>
  Cache.make<ThreadId, ThreadDetail | null>({
    capacity,
    timeToLive: '30 minutes',
    lookup: () => Effect.succeed(null),
  })

const dropOpening = (opening: SubscriptionRef.SubscriptionRef<ThreadDetail | null>, id: ThreadId) =>
  SubscriptionRef.update(opening, (detail) => (detail?.id === id ? null : detail))

const makeRecentThreads = Effect.gen(function* () {
  const signal = yield* BrowserAccessSignal

  const stores = Effect.all({
    visited: snapshots(12),
    prepared: snapshots(1),
    opening: SubscriptionRef.make<ThreadDetail | null>(null),
  })

  let cache: Effect.Success<typeof stores> | undefined = yield* stores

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

  const retain = (detail: ThreadDetail) =>
    Effect.suspend(() =>
      cache
        ? Effect.all(
            [
              Cache.invalidate(cache.prepared, detail.id),
              Cache.set(cache.visited, detail.id, detail),
              dropOpening(cache.opening, detail.id),
            ],
            { discard: true },
          )
        : Effect.void,
    )

  const get = Effect.fnUntraced(function* (id: ThreadId) {
    const active = cache

    if (!active) {
      return null
    }

    const prepared = Option.getOrNull(yield* Cache.getOption(active.prepared, id))

    if (prepared) {
      yield* retain(prepared)

      return cache === active ? prepared : null
    }

    const visited = yield* Cache.getOption(active.visited, id)

    return cache === active ? Option.getOrNull(visited) : null
  })

  const opening = (id: ThreadId) =>
    Stream.suspend(() =>
      cache
        ? SubscriptionRef.changes(cache.opening).pipe(
            Stream.debounce(openingDelay),
            Stream.filter((detail) => detail?.id === id && cache !== undefined),
          )
        : Stream.empty,
    )

  return {
    retain,
    get,
    opening,
    open: (detail: ThreadDetail) =>
      Effect.suspend(() => (cache ? SubscriptionRef.set(cache.opening, detail) : Effect.void)),
    prepare: (detail: ThreadDetail) =>
      Effect.suspend(() => (cache ? Cache.set(cache.prepared, detail.id, detail) : Effect.void)),
    forget: (id: ThreadId) =>
      Effect.suspend(() =>
        cache
          ? Effect.all(
              [
                Cache.invalidate(cache.visited, id),
                Cache.invalidate(cache.prepared, id),
                dropOpening(cache.opening, id),
              ],
              { discard: true },
            )
          : Effect.void,
      ),
    clear: Effect.suspend(() =>
      cache
        ? Effect.all(
            [
              Cache.invalidateAll(cache.visited),
              Cache.invalidateAll(cache.prepared),
              SubscriptionRef.set(cache.opening, null),
            ],
            { discard: true },
          )
        : Effect.void,
    ),
    close: Effect.sync(close),
  }
})

export class RecentThreads extends Context.Service<
  RecentThreads,
  Effect.Success<typeof makeRecentThreads>
>()('workspace/RecentThreads') {
  static readonly layer = Layer.effect(this, makeRecentThreads)
}

export class GetRecentThread extends Query.StreamService<GetRecentThread>()(
  'workspace/GetRecentThread',
  {
    args: { id: ThreadId, navigation: Schema.Natural },
    success: Schema.NullOr(ThreadDetail),
    idleTimeToLive: 0,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      RecentThreads,
      (recent) =>
        ({ id }) =>
          Stream.fromEffect(recent.get(id)).pipe(
            Stream.flatMap((detail) =>
              detail
                ? Stream.succeed(detail)
                : Stream.concat(Stream.succeed(null), recent.opening(id)),
            ),
          ),
    ),
  )
}
