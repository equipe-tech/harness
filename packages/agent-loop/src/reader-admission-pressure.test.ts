import { expect, test } from 'bun:test'

import { Effect, Fiber, Scheduler } from 'effect'

import { makeReaderAdmission, ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'

test('a later command cannot take the opening promised to a suspended input owner', () =>
  Effect.gen(function* () {
    const acquire = makeReaderAdmission(1)
    const read = Effect.scoped(acquire)
    const start = Effect.forkChild({ startImmediately: true })
    const command = read.pipe(Effect.provideService(ReaderPriority, 'Command'))
    const scheduler = new Scheduler.MixedScheduler()
    let pause = false

    scheduler.shouldYield = () => {
      const result = pause

      pause = false

      return result
    }

    const owner = read.pipe(
      Effect.provideService(ThreadReadPolicy, () => 'Command'),
      Effect.provideService(Scheduler.Scheduler, scheduler),
    )

    const pending = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* acquire

        const abandoned = yield* start(command)
        const waiting = yield* Effect.replicateEffect(start(command), 63)
        const withdrawn = yield* start(owner)
        const selected = yield* start(owner)
        const next = yield* start(owner)

        yield* Fiber.interrupt(withdrawn)

        pause = true

        yield* Fiber.interrupt(abandoned)

        const later = yield* start(Effect.flip(command))
        const reply = later.pollUnsafe()

        yield* Fiber.interrupt(selected)

        expect(reply).toMatchObject({
          _tag: 'Success',
          value: { reason: { _tag: 'LockTimeoutError' } },
        })

        expect((yield* start(Effect.flip(command))).pollUnsafe()).toMatchObject({
          _tag: 'Success',
          value: { reason: { _tag: 'LockTimeoutError' } },
        })

        expect(waiting.every((reader) => reader.pollUnsafe() === undefined)).toBe(true)

        const cancel = yield* start(read.pipe(Effect.provideService(ReaderPriority, 'Cancel')))

        return [cancel, ...waiting, next]
      }),
    )

    yield* Fiber.joinAll(pending)

    yield* read
  }).pipe(Effect.timeout('10 seconds'), Effect.runPromise))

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
