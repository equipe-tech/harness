import { ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import {
  Cache,
  Context,
  Effect,
  Layer,
  Option,
  PubSub,
  Schema,
  Stream,
  SubscriptionRef,
} from 'effect'
import { Query } from 'effect/ui'

import { OpeningThread, PartialThread } from '../workspace/services/thread-frames.ts'
import type { ThreadWords } from '../workspace/thread-excerpt.ts'

export const BrowserAccessSignal = Context.Reference<AbortSignal | undefined>(
  'workspace/BrowserAccessSignal',
  { defaultValue: () => undefined },
)

const snapshots = (capacity: number) =>
  Cache.make<ThreadId, ThreadDetail | null>({
    capacity,
    timeToLive: '30 minutes',
    lookup: () => Effect.succeed(null),
  })

type Opening = typeof PartialThread.Type

type Excerpt = { sequence: number; words: ThreadWords; generation: number }

const previewWords = Cache.make<ThreadId, Excerpt | null>({
  capacity: 16,
  timeToLive: '1 minute',
  lookup: () => Effect.succeed(null),
})

const settledForPreview = ({ starting, runId, streaming }: ThreadDetail) =>
  !starting && runId === undefined && !streaming

const makeRecentThreads = Effect.gen(function* () {
  const signal = yield* BrowserAccessSignal

  const stores = Effect.all({
    visited: snapshots(12),
    prepared: snapshots(1),
    excerpts: previewWords,
  })

  const openings = yield* SubscriptionRef.make<ReadonlyMap<ThreadId, Opening>>(new Map())
  const excerptFailures = yield* PubSub.unbounded<{ id: ThreadId; generation: number }>()

  let cache: Effect.Success<typeof stores> | undefined = yield* stores
  let excerptsEnabled = true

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
        ? Effect.andThen(
            Cache.invalidate(cache.prepared, detail.id),
            Cache.set(cache.visited, detail.id, detail),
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

  const getExcerpt = Effect.fnUntraced(function* (id: ThreadId, sequence: number | undefined) {
    const active = cache

    if (!active || !excerptsEnabled || sequence === undefined) {
      return null
    }

    const entry = Option.getOrNull(yield* Cache.getOption(active.excerpts, id))

    return cache === active && excerptsEnabled && entry?.sequence === sequence
      ? { sequence, words: entry.words }
      : null
  })

  const excerptRetries = (id: ThreadId, generation: number) =>
    Effect.map(PubSub.subscribe(excerptFailures), (subscription) =>
      Stream.fromSubscription(subscription).pipe(
        Stream.filter((failed) => failed.id === id && failed.generation === generation),
      ),
    )

  const failExcerptRead = (id: ThreadId, generation: number) =>
    Effect.suspend(() =>
      cache
        ? Effect.asVoid(
            Cache.invalidateWhen(
              cache.excerpts,
              id,
              (entry) => entry !== null && entry.generation <= generation,
            ).pipe(Effect.andThen(PubSub.publish(excerptFailures, { id, generation }))),
          )
        : Effect.void,
    )

  const rememberExcerpt = (detail: ThreadDetail, { prompt, answer }: ThreadWords, generation = 0) =>
    Effect.suspend(() => {
      if (!cache || !excerptsEnabled) {
        return Effect.void
      }

      const { id, sequence } = detail

      return !settledForPreview(detail) || (prompt ?? answer) === null
        ? Cache.invalidate(cache.excerpts, id)
        : Cache.set(cache.excerpts, id, { sequence, words: { prompt, answer }, generation })
    })

  const clear = Effect.suspend(() =>
    cache
      ? Effect.all(
          [
            Cache.invalidateAll(cache.visited),
            Cache.invalidateAll(cache.prepared),
            Cache.invalidateAll(cache.excerpts),
          ],
          { discard: true },
        )
      : Effect.void,
  )

  const observeWorkspace = (preview: boolean, reconnecting: boolean | undefined) =>
    Effect.suspend(() => {
      excerptsEnabled = !preview && !reconnecting

      return preview
        ? clear
        : cache && reconnecting
          ? Cache.invalidateAll(cache.excerpts)
          : Effect.void
    })

  const opening = (id: ThreadId) =>
    SubscriptionRef.changes(openings).pipe(
      Stream.map((current) => (cache && current.get(id)) ?? null),
      Stream.changesWith((previous, next) => previous === next),
      Stream.debounce('300 millis'),
    )

  const trackOpening = <A, E, R>(id: ThreadId, watch: Stream.Stream<A, E, R>) =>
    Stream.suspend(() => {
      let shown: Opening | undefined

      const show = (next: Opening | undefined) =>
        SubscriptionRef.update(openings, (current) => {
          if (next === undefined && current.get(id) !== shown) {
            return current
          }

          const kept = new Map(current)

          if (next) {
            kept.set(id, next)
          } else {
            kept.delete(id)
          }

          shown = next

          return kept
        })

      const hide = Effect.suspend(() => (shown ? show(undefined) : Effect.void))

      return watch.pipe(
        Stream.tap(() => hide),
        Stream.provideService(OpeningThread, show),
        Stream.ensuring(hide),
      )
    })

  return {
    retain,
    get,
    getExcerpt,
    failExcerptRead,
    excerptRetries,
    rememberExcerpt,
    observeWorkspace,
    opening,
    trackOpening,
    prepare: (detail: ThreadDetail) =>
      Effect.suspend(() => (cache ? Cache.set(cache.prepared, detail.id, detail) : Effect.void)),
    forget: (id: ThreadId) =>
      Effect.suspend(() =>
        cache
          ? Effect.all(
              [
                Cache.invalidate(cache.visited, id),
                Cache.invalidate(cache.prepared, id),
                Cache.invalidate(cache.excerpts, id),
              ],
              { discard: true },
            )
          : Effect.void,
      ),
    clear,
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
    success: Schema.NullOr(PartialThread),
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
