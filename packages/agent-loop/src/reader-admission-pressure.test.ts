import { expect, test } from 'bun:test'

import { Effect, Fiber } from 'effect'

import { makeReaderAdmission, ThreadReadPolicy } from './reader-admission.ts'

test('acknowledged owners recheck a single opening without overfilling the reader line', () =>
  Effect.gen(function* () {
    const acquire = makeReaderAdmission(1)
    const read = Effect.scoped(acquire)
    const start = Effect.forkChild({ startImmediately: true })
    const owner = read.pipe(Effect.provideService(ThreadReadPolicy, () => 'Wait'))

    const pending = yield* Effect.gen(function* () {
      yield* acquire

      const abandoned = yield* start(read)
      const others = yield* Effect.replicateEffect(start(read), 63)
      const first = yield* start(owner)
      const second = yield* start(owner)

      yield* Fiber.interrupt(abandoned)

      expect((yield* Effect.flip(read)).reason._tag).toBe('LockTimeoutError')

      return [first, second, ...others]
    }).pipe(Effect.scoped)

    yield* Fiber.joinAll(pending)

    yield* read
  }).pipe(Effect.timeout('30 seconds'), Effect.runPromise))
