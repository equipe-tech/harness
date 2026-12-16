import { Effect } from 'effect'
import type { Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

export const coalesceQueuedRead = Effect.fnUntraced(function* <Worker, A>(
  lease: Effect.Effect<Worker, SqlError, Scope.Scope>,
  dispatch: (worker: Worker) => Effect.Effect<A, SqlError>,
) {
  const read: Effect.Effect<A, SqlError> = Effect.gen(function* () {
    yield* Effect.yieldNow

    const worker = yield* lease

    yield* closeGroup

    return yield* dispatch(worker)
  }).pipe(Effect.scoped)

  const [queued, closeGroup] = yield* Effect.cachedInvalidateWithTTL(read, 0)

  return queued
})
