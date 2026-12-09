import { expect, test } from 'bun:test'

import { Clock, Effect, Queue, Sink, Stream } from 'effect'
import type { Duration } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { holdWhileWorking, keepAwake } from './keep-awake.ts'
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

const exitingAfter = (lifetime: Duration.Input) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.as(Effect.sleep(lifetime), ChildProcessSpawner.ExitCode(1)),
    exitStatus: Effect.never,
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  })

test('restarts an exited inhibitor only until the grace ends', async () => {
  const starts = await Effect.gen(function* () {
    const working = yield* Queue.unbounded<boolean>()
    const lifetimes: ReadonlyArray<Duration.Input> = ['10 seconds', '43 seconds', '1 hour']
    const starts: Array<string> = []

    const spawner = ChildProcessSpawner.make(() =>
      Effect.map(Clock.currentTimeMillis, (at) => {
        starts.push(`start at ${at / 1000}s`)

        return exitingAfter(lifetimes[starts.length - 1] ?? '1 hour')
      }),
    )

    yield* Effect.forkScoped(
      keepAwake(Stream.fromQueue(working)).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    )

    yield* Queue.offer(working, true)

    yield* until(() => starts.length === 1)

    yield* Queue.offer(working, false)

    yield* pendingSleeps(2)

    yield* TestClock.adjust('1 hour')

    return [...starts]
  }).pipe(runTimed, Effect.runPromise)

  expect(starts).toEqual(['start at 0s', 'start at 15s'])
})
