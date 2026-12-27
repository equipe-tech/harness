import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Exit, Fiber } from 'effect'

import { ThreadWriteOrder } from './thread-write-order.ts'

const a = ThreadId.make('a')
const b = ThreadId.make('b')
const c = ThreadId.make('c')

test('starts each write after the earlier writes of its threads and passes a failure', async () => {
  await Effect.gen(function* () {
    const inOrder = yield* ThreadWriteOrder
    const started: Array<string> = []

    const write = Effect.fnUntraced(function* (name: string, threads: ReadonlyArray<ThreadId>) {
      const reply = yield* Deferred.make<void, 'Refused'>()

      const fiber = yield* Effect.sync(() => started.push(name)).pipe(
        Effect.andThen(Deferred.await(reply)),
        inOrder(threads),
        Effect.forkScoped({ startImmediately: true }),
      )

      return { reply, fiber }
    })

    const pin = yield* write('pin a', [a])
    const place = yield* write('place b by a', [b, a])
    const group = yield* write('group b', [b])

    yield* write('pin c', [c])

    expect(started).toEqual(['pin a', 'pin c'])

    yield* Deferred.fail(pin.reply, 'Refused')

    expect(Exit.isFailure(yield* Fiber.await(pin.fiber))).toBe(true)

    yield* Effect.yieldNow

    expect(started).toEqual(['pin a', 'pin c', 'place b by a'])

    yield* Deferred.succeed(place.reply, undefined)

    yield* Fiber.await(place.fiber)

    yield* Effect.yieldNow

    expect(started).toEqual(['pin a', 'pin c', 'place b by a', 'group b'])

    yield* Deferred.succeed(group.reply, undefined)
  }).pipe(
    Effect.scoped,
    Effect.provide(ThreadWriteOrder.layer),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  )
})
