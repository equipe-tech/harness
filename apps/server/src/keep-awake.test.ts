import { expect, test } from 'bun:test'

import { Clock, Deferred, Effect, Queue, Sink, Stream } from 'effect'
import type { Duration } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'

import { activeWork } from './continuable-waits.ts'
import { displaySleep, holdWhileWorking, keepAwake, systemSleep } from './keep-awake.ts'
import { runTimed } from './scenario.test-utils.ts'
import { makeThreadChanges } from './thread-changes.ts'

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

test('keeps one hold from a run to its wait and releases only after a fresh read', async () => {
  const events = await Effect.gen(function* () {
    const working = yield* Queue.unbounded<boolean>()
    const gate = yield* Deferred.make<boolean>()
    const events: Array<string> = []
    let reads = 0

    const record = (event: string) =>
      Effect.map(Clock.currentTimeMillis, (at) => {
        events.push(`${event} at ${at / 1000}s`)
      })

    const waits = Effect.suspend(() => {
      reads++

      return reads === 1 ? Deferred.await(gate) : Effect.succeed(reads === 2)
    })

    yield* Effect.forkScoped(
      holdWhileWorking(
        activeWork(Stream.fromQueue(working), waits, makeThreadChanges()),
        record('start').pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => record('release')),
        ),
      ),
    )

    yield* Queue.offer(working, true)

    yield* until(() => events.length === 1)

    yield* Queue.offer(working, false)

    yield* until(() => reads === 1)

    yield* TestClock.adjust('10 minutes')

    yield* Deferred.succeed(gate, true)

    yield* until(() => reads === 2)

    yield* TestClock.adjust('1 minute')

    yield* until(() => reads === 3)

    yield* pendingSleeps(2)

    yield* TestClock.adjust('59 seconds')

    expect(events).toEqual(['start at 0s'])

    yield* TestClock.adjust('1 second')

    yield* until(() => events.length === 2)

    return [...events]
  }).pipe(runTimed, Effect.runPromise)

  expect(events).toEqual(['start at 0s', 'release at 720s'])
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
      keepAwake(Stream.fromQueue(working), systemSleep).pipe(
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

const command = (held: typeof displaySleep, platform: 'darwin' | 'linux') => {
  const made = held[platform]?.('42')

  return made?._tag === 'StandardCommand' ? [made.command, ...made.args].join(' ') : undefined
}

test('holds the display apart from system sleep', () => {
  expect(command(systemSleep, 'darwin')).toBe('caffeinate -i -s -w 42')
  expect(command(displaySleep, 'darwin')).toBe('caffeinate -d -w 42')
  expect(command(systemSleep, 'linux')).toStartWith('systemd-inhibit --what=sleep ')
  expect(command(displaySleep, 'linux')).toStartWith('systemd-inhibit --what=idle ')
})
