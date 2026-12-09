import { expect, test } from 'bun:test'

import { Clock, Effect, Queue, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { holdWhileWorking } from './keep-awake.ts'
import { runTimed } from './scenario.test-utils.ts'

const until = (done: () => boolean) =>
  Effect.yieldNow.pipe(Effect.repeat({ until: done, times: 100 }))

const pendingSleeps = (count: number) =>
  TestClock.testClockWith((clock) => until(() => clock.stateUnsafe().sleeps.length === count))

test('holds once per busy period and releases only after the grace', async () => {
  const events = await Effect.gen(function* () {
    const working = yield* Queue.unbounded<boolean>()
    const events: Array<string> = []

    const record = (event: string) =>
      Effect.flatMap(Clock.currentTimeMillis, (at) =>
        Effect.sync(() => events.push(`${event} at ${at / 1000}s`)),
      )

    const send = (busy: boolean) => Queue.offer(working, busy)

    yield* Effect.forkScoped(
      holdWhileWorking(
        Stream.fromQueue(working),
        record('start').pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => record('release')),
        ),
      ),
    )

    yield* send(false)

    yield* pendingSleeps(1)

    yield* send(true)

    yield* until(() => events.length === 1)

    yield* send(false)

    yield* pendingSleeps(1)

    yield* TestClock.adjust('59 seconds')

    yield* send(true)

    yield* pendingSleeps(0)

    yield* TestClock.adjust('10 minutes')

    yield* send(false)

    yield* pendingSleeps(1)

    yield* TestClock.adjust('59 seconds')

    yield* TestClock.adjust('1 second')

    yield* until(() => events.length === 2)

    yield* send(true)

    yield* until(() => events.length === 3)

    return [...events]
  }).pipe(runTimed, Effect.runPromise)

  expect(events).toEqual(['start at 0s', 'release at 719s', 'start at 719s'])
})
