import { expect, test } from 'bun:test'

import { Effect, Exit, Fiber, Scheduler, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { makeReaderAdmission, ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'

test('only one early read proceeds when a busy reader returns before the deadline', () =>
  Effect.gen(function* () {
    const acquire = makeReaderAdmission(2)
    const owner = yield* Scope.make()
    let started = 0

    yield* Scope.provide(acquire, owner)

    const read = acquire.pipe(
      Effect.provideService(ReaderPriority, { reserveLastUntil: 250_000_000n }),
      Effect.andThen(() => {
        started++

        return Effect.never
      }),
      Effect.scoped,
      Effect.forkChild({ startImmediately: true }),
    )

    const readers = yield* Effect.replicateEffect(read, 2)

    yield* TestClock.adjust('100 millis')

    expect(started).toBe(0)

    yield* Scope.close(owner, Exit.void)

    yield* TestClock.adjust(0)

    expect(started).toBe(1)

    yield* TestClock.adjust('150 millis')

    expect(started).toBe(2)

    yield* Fiber.interruptAll(readers)
  }).pipe(Effect.provide(TestClock.layer()), Effect.timeout('10 seconds'), Effect.runPromise))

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
