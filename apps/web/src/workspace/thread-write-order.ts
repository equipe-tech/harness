import type { ThreadId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Layer } from 'effect'

const makeThreadWriteOrder = () => {
  const latest = new Map<ThreadId, Deferred.Deferred<void>>()

  return (threads: ReadonlyArray<ThreadId>) =>
    <A, E, R>(write: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const own = Deferred.makeUnsafe<void>()
        const earlier = new Set(threads.flatMap((id) => latest.get(id) ?? []))

        for (const id of threads) {
          latest.set(id, own)
        }

        const release = Effect.suspend(() => {
          for (const id of threads) {
            if (latest.get(id) === own) {
              latest.delete(id)
            }
          }

          return Deferred.succeed(own, undefined)
        })

        return Effect.forEach(earlier, (prior) => Deferred.await(prior), { discard: true }).pipe(
          Effect.andThen(write),
          Effect.ensuring(release),
        )
      })
}

export class ThreadWriteOrder extends Context.Service<
  ThreadWriteOrder,
  ReturnType<typeof makeThreadWriteOrder>
>()('web/ThreadWriteOrder') {
  static readonly layer = Layer.sync(ThreadWriteOrder, makeThreadWriteOrder)
}
