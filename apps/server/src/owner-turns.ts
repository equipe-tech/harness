import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect } from 'effect'

export const makeOwnerTurns = () => {
  const turns = new Map<ThreadId, Set<Deferred.Deferred<void>>>()

  const leave = (id: ThreadId) => {
    const waiting = turns.get(id)
    const next = waiting?.values().next().value

    if (next) {
      waiting?.delete(next)

      Deferred.doneUnsafe(next, Effect.void)
    } else {
      turns.delete(id)
    }
  }

  const enter = (id: ThreadId) =>
    Effect.suspend(() => {
      const waiting = turns.get(id)

      if (!waiting) {
        turns.set(id, new Set())

        return Effect.void
      }

      const turn = Deferred.makeUnsafe<void>()

      waiting.add(turn)

      return Effect.interruptible(Deferred.await(turn)).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (!waiting.delete(turn)) {
              leave(id)
            }
          }),
        ),
      )
    })

  return {
    take: (id: ThreadId) => {
      if (turns.has(id)) {
        return undefined
      }

      turns.set(id, new Set())

      return () => leave(id)
    },
    withTurn: <A, E, R>(id: ThreadId, run: Effect.Effect<A, E, R>) =>
      Effect.acquireUseRelease(
        enter(id),
        () => run,
        () => Effect.sync(() => leave(id)),
      ),
  }
}
