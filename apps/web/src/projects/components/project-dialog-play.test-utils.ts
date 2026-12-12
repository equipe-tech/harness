import { Effect, Layer } from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlLocator } from 'effect/ui/html/testing'
import { TestHost } from 'effect/ui/testing'

export const button = (name: string) => HtmlLocator.role('button', { name })

export const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | TestHost.TestHost>) =>
  effect.pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.runPromise,
  )
