import { Deferred, Effect, Fiber, References, Schedule, Scope, Stream } from 'effect'

import type { ModelProvider } from './model-provider.ts'
import type { LimitRefusal } from './request-limit.ts'
import type { Streaming } from './run-response.ts'
import type { BoardDispatch } from './run-start.ts'

const backoff = Schedule.min([Schedule.exponential('100 millis'), Schedule.spaced('5 seconds')])

type StartProvider = () => ReturnType<ModelProvider['Service']['stream']>

const firstPull = Effect.fnUntraced(function* (start: StartProvider) {
  const pull = yield* Stream.toPull(start())
  let next: typeof pull = yield* Effect.exit(pull)

  return Effect.suspend(() => {
    const current = next

    next = pull

    return current
  })
})

const enterBoardProvider = Effect.fnUntraced(function* (
  { stop, retrySequence }: Streaming,
  { check }: BoardDispatch,
  start: StartProvider,
) {
  const scope = yield* Effect.scope

  const enter = Effect.gen(function* () {
    if (!(yield* check(retrySequence)) || Deferred.isDoneUnsafe(stop)) {
      return
    }

    return yield* firstPull(start).pipe(
      Scope.provide(scope),
      Effect.provideService(References.PreventSchedulerYield, true),
      Effect.forkChild({ startImmediately: true }),
    )
  })

  const opening = yield* Effect.scoped(enter).pipe(Effect.retry({ schedule: backoff }))

  return opening ? Stream.fromPull(Fiber.join(opening)) : Stream.empty
})

export const providerDispatch = (
  phase: Streaming,
  superseded: boolean,
  start: StartProvider,
  refusal: ReturnType<LimitRefusal>,
) => {
  const { dispatchWake, stop } = phase
  let pending = superseded ? undefined : dispatchWake

  const enter = Effect.gen(function* () {
    if (superseded || Deferred.isDoneUnsafe(stop)) {
      return Stream.empty
    }

    const refused = yield* refusal

    if (refused) {
      pending = undefined

      return Stream.fail(refused)
    }

    if (!dispatchWake) {
      return start()
    }

    return yield* enterBoardProvider(phase, dispatchWake, () => {
      pending = undefined

      return start()
    })
  })

  return { enter, pending: () => pending?.retire }
}
