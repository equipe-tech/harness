import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Queue } from 'effect'
import { TestClock } from 'effect/testing'

import { makeIdleThreads } from './idle-threads.ts'
import { noMeterSources } from './workspace-meters.ts'

test('a blocked shared check cannot suppress subsequent ticks and stops with the last tab', () =>
  Effect.gen(function* () {
    const baseline = yield* Deferred.make<void>()
    const ready = yield* Deferred.make<void>()
    const interrupted = yield* Deferred.make<void>()
    const wakes = yield* Queue.unbounded<string>()

    const blocked = Deferred.succeed(ready, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
    )

    const { subscribe } = yield* makeIdleThreads(
      new Set<ThreadId>(),
      Deferred.await(baseline).pipe(Effect.as(blocked)),
      noMeterSources,
    )

    const observe = (name: string) =>
      subscribe({
        wake: () => Queue.offerUnsafe(wakes, name),
        view: () => ({
          id: ThreadId.make(name),
          cwd: undefined,
          branch: null,
          live: false,
          checkRun: false,
          ahead: () => false,
        }),
      })

    yield* Effect.gen(function* () {
      yield* observe('first')

      yield* Effect.gen(function* () {
        yield* observe('second')

        yield* TestClock.adjust('2 seconds')

        expect(yield* Queue.clear(wakes)).toEqual(['first', 'second'])

        yield* Deferred.succeed(baseline, undefined)

        yield* TestClock.adjust('2 seconds')

        expect(yield* Queue.clear(wakes)).toEqual(['first', 'second'])

        yield* TestClock.adjust('2 seconds')

        yield* Deferred.await(ready)

        yield* TestClock.adjust('2 seconds')

        expect(yield* Queue.clear(wakes)).toEqual(['first', 'second'])
      }).pipe(Effect.scoped)

      yield* TestClock.adjust('2 seconds')

      expect(yield* Queue.clear(wakes)).toEqual(['first'])
    }).pipe(Effect.scoped)

    expect(yield* Deferred.isDone(interrupted)).toBe(true)
  }).pipe(
    Effect.scoped,
    Effect.provide(TestClock.layer()),
    Effect.timeout('5 seconds'),
    Effect.runPromise,
  ))
