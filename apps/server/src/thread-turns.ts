import type { ThreadId } from '@harness/contracts/ids'
import { Effect, Fiber, RcMap, Semaphore } from 'effect'

export const makeThreadTurns = Effect.gen(function* () {
  const scope = yield* Effect.scope
  const turns = yield* RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) })

  return <A, E>(id: ThreadId, work: Effect.Effect<A, E>) =>
    RcMap.get(turns, id).pipe(
      Effect.flatMap((turn) => turn.withPermit(work)),
      Effect.scoped,
      Effect.forkIn(scope, { startImmediately: true }),
      Effect.flatMap(Fiber.join),
    )
})
