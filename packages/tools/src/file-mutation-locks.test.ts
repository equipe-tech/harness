import { expect, test } from 'bun:test'

import { Deferred, Effect, Fiber } from 'effect'

import { FileMutationLocks } from './file-mutation-locks.ts'

test('cancelling a blocked multi-path writer releases its first path', async () => {
  const observed = await Effect.runPromise(
    Effect.gen(function* () {
      const locks = yield* FileMutationLocks
      const ownsSecond = yield* Deferred.make<void>()
      const releaseSecond = yield* Deferred.make<void>()
      const ranCancelledWriter = yield* Deferred.make<void>()
      const ranNextWriter = yield* Deferred.make<void>()

      const holder = yield* locks
        .withPaths(
          ['b'],
          Deferred.succeed(ownsSecond, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSecond)),
          ),
        )
        .pipe(Effect.forkScoped)

      yield* Deferred.await(ownsSecond)

      const waiting = yield* locks
        .withPaths(['a', 'b'], Deferred.succeed(ranCancelledWriter, undefined))
        .pipe(Effect.forkScoped({ startImmediately: true }))

      const next = yield* locks
        .withPaths(['a'], Deferred.succeed(ranNextWriter, undefined))
        .pipe(Effect.forkScoped({ startImmediately: true }))

      const wasBlocked = !Deferred.isDoneUnsafe(ranNextWriter)

      yield* Fiber.interrupt(waiting)

      yield* Fiber.join(next)

      const secondStillHeld = !Deferred.isDoneUnsafe(releaseSecond)

      yield* Deferred.succeed(releaseSecond, undefined)

      yield* Fiber.join(holder)

      return {
        wasBlocked,
        secondStillHeld,
        cancelledWriterRan: Deferred.isDoneUnsafe(ranCancelledWriter),
      }
    }).pipe(Effect.scoped, Effect.provide(FileMutationLocks.layer), Effect.timeout('30 seconds')),
  )

  expect(observed).toEqual({ wasBlocked: true, secondStillHeld: true, cancelledWriterRan: false })
})
