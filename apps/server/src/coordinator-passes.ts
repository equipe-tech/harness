import type { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

type CoordinatorPass = {
  readonly sequence: number | undefined
  readonly reason: 'Wake' | 'Tick'
}

export const makeCoordinatorPasses = (
  reconcile: (id: ThreadId, pass: CoordinatorPass) => Effect.Effect<void>,
) => {
  const requested = new Map<ThreadId, CoordinatorPass>()
  const active = new Set<ThreadId>()

  const next = (id: ThreadId) =>
    Effect.suspend(() => {
      const pass = requested.get(id)

      requested.delete(id)

      return pass === undefined ? Effect.void : reconcile(id, pass)
    })

  const drain = (id: ThreadId) =>
    Effect.gen(function* () {
      while (requested.has(id)) {
        yield* next(id)
      }

      active.delete(id)
    })

  const request = (id: ThreadId, pass: CoordinatorPass) =>
    Effect.suspend(() => {
      const reason = requested.get(id)?.reason === 'Tick' ? 'Tick' : pass.reason

      requested.set(id, { ...pass, reason })

      if (active.has(id)) {
        return Effect.void
      }

      active.add(id)

      return Effect.asVoid(Effect.forkChild(drain(id)))
    })

  return { request, active: (): ReadonlySet<ThreadId> => active }
}
