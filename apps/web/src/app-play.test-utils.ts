import { Effect, Layer, Queue } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { TestHost } from 'effect/ui/testing'

export const settled = <A>(queue: Queue.Queue<A>, value: A) =>
  Queue.offer(queue, value).pipe(Effect.andThen(TestHost.settle))

export const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | TestHost.TestHost>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
