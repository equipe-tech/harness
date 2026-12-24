import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Scheduler } from 'effect'

import { makeOwnerTurns } from './owner-turns.ts'

const id = ThreadId.make('owned')

test('owners of one thread run in arrival order, past a waiter that gave up', () =>
  Effect.gen(function* () {
    const turns = makeOwnerTurns()
    const order: Array<string> = []
    const release = yield* Deferred.make<void>()

    const own = (name: string) =>
      turns
        .withTurn(
          id,
          Effect.andThen(
            Effect.sync(() => order.push(name)),
            name === 'first' ? Deferred.await(release) : Effect.void,
          ),
        )
        .pipe(Effect.forkChild({ startImmediately: true }))

    const first = yield* own('first')
    const abandoned = yield* own('abandoned')
    const second = yield* own('second')
    const third = yield* own('third')

    expect(turns.take(id)).toBeUndefined()

    yield* Fiber.interrupt(abandoned)

    yield* Deferred.succeed(release, undefined)

    yield* Fiber.joinAll([first, second, third])

    expect(order).toEqual(['first', 'second', 'third'])

    const leave = turns.take(id)

    expect(leave).toBeFunction()
    expect(turns.take(id)).toBeUndefined()

    leave?.()

    expect(turns.take(id)).toBeFunction()
  }).pipe(Effect.runPromise))

test('a turn granted to an owner that is interrupted before it runs goes to the next one', () =>
  Effect.gen(function* () {
    for (const budget of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const turns = makeOwnerTurns()
      const leave = turns.take(id)

      const waiting = yield* turns
        .withTurn(id, Effect.never)
        .pipe(
          Effect.provideService(Scheduler.MaxOpsBeforeYield, budget),
          Effect.forkChild({ startImmediately: true }),
        )

      yield* Effect.yieldNow

      yield* Effect.yieldNow

      const next = yield* turns
        .withTurn(id, Effect.succeed('next'))
        .pipe(Effect.forkChild({ startImmediately: true }))

      leave?.()

      yield* Fiber.interrupt(waiting)

      expect(yield* Fiber.join(next)).toBe('next')
    }
  }).pipe(Effect.timeout('2 seconds'), Effect.runPromise))
