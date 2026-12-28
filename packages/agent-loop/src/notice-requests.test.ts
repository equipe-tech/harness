import { expect, test } from 'bun:test'

import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Deferred, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import type { scriptedProvider } from './agent-loop.fixture.ts'
import {
  exec,
  loopLayer,
  responseEnded,
  signal,
  stop,
  testTool,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { MemoryReader } from './context-memory.ts'
import { ProviderError } from './model-provider.ts'
import { CommandWaitStarted } from './nested-waits.ts'
import { requestAfter } from './response-recovery.ts'
import {
  heard,
  history,
  notify,
  notifyOnce,
  provide,
  start,
  unguarded,
} from './thread-notices.fixture.ts'
import type { ThreadStore } from './thread-store.ts'
import type { Tool } from './tool-registry.ts'

const runLoop = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  program: Effect.Effect<A, E, AgentLoop | ThreadStore>,
  options: { readonly tools?: ReadonlyArray<Tool>; readonly refresh?: Effect.Effect<void> } = {},
) =>
  program.pipe(
    Effect.provide(
      loopLayer(provider.layer, options.tools ?? [], unguarded).pipe(
        Layer.provide(
          Layer.succeed(MemoryReader, () => Effect.as(options.refresh ?? Effect.void, undefined)),
        ),
      ),
    ),
    Effect.timeout('10 seconds'),
    Effect.runPromise,
  )

const reads = (events: ReadonlyArray<ThreadEvent>) =>
  events.filter(({ _tag }) => _tag === 'ThreadNoticeRead')

const streamFailed = Stream.fail(
  new ProviderError({ reason: 'StreamFailed', message: 'Fixture failed.' }),
)

test('a notice that arrives while a retry refreshes its request is in the request that is sent', async () => {
  const refreshing = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const provider = provide([() => streamFailed, stop])
  let memoryReads = 0

  const refresh = Effect.suspend(() => {
    memoryReads += 1

    return memoryReads === 3
      ? Effect.andThen(signal(refreshing), Deferred.await(release))
      : Effect.void
  })

  await runLoop(
    provider,
    Effect.gen(function* () {
      const running = yield* start

      yield* history.pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.repeat({
          until: (events) => events.some(({ _tag }) => _tag === 'ResponseRetryScheduled'),
        }),
      )

      yield* TestClock.adjust('3 seconds')

      yield* Deferred.await(refreshing)

      expect(yield* notify('hold')).toBe('queued')

      yield* signal(release)

      yield* Fiber.join(running)

      expect(provider.requests).toHaveLength(2)
      expect(heard(provider.requestAt(1), 'hold')).toBe(1)
      expect(reads(yield* history)).toHaveLength(1)
    }).pipe(Effect.provide(TestClock.layer())),
    { refresh },
  )
})

test('a notice between the first request and its launch keeps the input that names the thread', async () => {
  const provider = provide([stop])

  await runLoop(
    provider,
    Effect.gen(function* () {
      const context = yield* Effect.context<AgentLoop | ThreadStore>()
      const clock = yield* Clock.Clock
      let sent = false
      let busy = false

      const interject = Effect.gen(function* () {
        const events = yield* history

        if (events.some(({ _tag }) => _tag === 'InputAccepted')) {
          sent = (yield* notifyOnce('hold')) === 'queued'
        }
      }).pipe(Effect.provideContext(context), Effect.orDie)

      const interjecting: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
        currentTimeMillis: Effect.suspend(() => {
          if (sent || busy) {
            return clock.currentTimeMillis
          }

          busy = true

          return interject.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                busy = false
              }),
            ),
            Effect.andThen(clock.currentTimeMillis),
          )
        }),
      }

      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'Do the work.', 'Interrupt')

      yield* loop.run(thread).pipe(Effect.provideService(Clock.Clock, interjecting))

      const accepted = (yield* history).filter(({ _tag }) => _tag === 'InputAccepted')

      expect(sent).toBe(true)
      expect(provider.requests).toHaveLength(1)
      expect(heard(provider.requestAt(0), 'hold')).toBe(1)
      expect(accepted).toHaveLength(1)
      expect(provider.requestAt(0).firstAcceptedSequence).toBe(accepted[0]?.sequence)
    }),
  )
})

test('a notice for a thread that builds a request reports busy instead of waiting', async () => {
  const building = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  await runLoop(
    provide([stop]),
    Effect.gen(function* () {
      const running = yield* start

      yield* Deferred.await(building)

      const answer = yield* Effect.timeoutOption(notifyOnce('hold'), '1 second')

      yield* signal(release)

      yield* Fiber.join(running)

      expect(Option.getOrUndefined(answer)).toBe('busy')
      expect(yield* notify('hold')).toBe('queued')
    }),
    { refresh: Effect.andThen(signal(building), Deferred.await(release)) },
  )
})

test('a call that waits for the lock of a waiting command does not hold a notice back', async () => {
  const waiting = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const patched = Deferred.makeUnsafe<void>()

  const command = testTool('command', {
    lockMode: 'exclusive',
    run: () =>
      Effect.flatten(CommandWaitStarted).pipe(
        Effect.andThen(signal(waiting)),
        Effect.andThen(Deferred.await(release)),
        Effect.as('built'),
      ),
  })

  const patch = testTool('patch', {
    lockMode: 'exclusive',
    run: () => Effect.as(signal(patched), 'patched'),
  })

  const provider = provide([
    () =>
      Stream.make(
        exec('edit', 'await Promise.all([tools.command({}), tools.patch({})])'),
        responseEnded('ToolUse'),
      ),
    () => {
      expect(Deferred.isDoneUnsafe(patched)).toBe(false)

      return Stream.concat(
        Stream.drain(Stream.fromEffect(Effect.andThen(signal(release), Deferred.await(patched)))),
        stop(),
      )
    },
  ])

  await runLoop(
    provider,
    Effect.gen(function* () {
      const running = yield* start

      yield* Deferred.await(waiting)

      yield* history.pipe(
        Effect.tap(() => Effect.yieldNow),
        Effect.repeat({
          until: (events) =>
            events.filter((event) => event._tag === 'ToolCallStarted' && event.nested).length === 2,
        }),
      )

      expect(yield* notify('hold')).toBe('queued')

      yield* Fiber.join(running)

      expect(heard(provider.requestAt(1), 'hold')).toBe(1)
    }),
    { tools: [command, patch] },
  )
})

test('only a request that a notice replaced hands its input and recovery state on', () => {
  const phase = {
    request: { firstAcceptedSequence: 4 },
    compactedForOverflow: true,
    withheldForRejection: true,
    retries: 2,
  }

  expect(requestAfter(phase, { ended: Option.none(), superseded: true })).toEqual({
    compactedForOverflow: true,
    withheldForRejection: true,
    retries: 2,
    startAt: 0,
    firstAcceptedSequence: 4,
  })

  expect(requestAfter(phase, { ended: Option.some('end'), superseded: false })).toEqual({
    compactedForOverflow: false,
    withheldForRejection: false,
    retries: 0,
    startAt: 0,
  })
})
