import { Effect, Layer } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { TestHost } from 'effect/ui/testing'

export { button } from '../../button-locator.fixture.ts'

export const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | TestHost.TestHost>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.runPromise,
  )
