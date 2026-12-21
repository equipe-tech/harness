import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { FileSystem } from 'effect'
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
      'fixture',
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

test('a leading stream and local activity wake only the affected views without lock files', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const active = ThreadId.make('local')
    const idle = ThreadId.make('idle')
    const streaming = ThreadId.make('streaming')
    const wakes = yield* Queue.unbounded<string>()

    const { subscribe } = yield* makeIdleThreads(
      filename,
      Effect.succeed(Effect.succeed(false)),
      noMeterSources,
      new Set([active]),
    )

    for (const id of [idle, active, streaming]) {
      yield* subscribe({
        wake: () => Queue.offerUnsafe(wakes, id),
        view: () => ({
          id,
          cwd: undefined,
          branch: null,
          live: false,
          checkRun: id !== streaming,
          ahead: () => id === streaming,
        }),
      })
    }

    yield* TestClock.adjust('2 seconds')

    expect(yield* Queue.take(wakes)).toBe('streaming')
    expect(yield* Queue.take(wakes)).toBe('local')
    expect(yield* Queue.clear(wakes)).toEqual([])
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.timeout('5 seconds'),
    Effect.runPromise,
  ))
