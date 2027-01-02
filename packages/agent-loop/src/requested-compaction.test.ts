import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { CompactionId, InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Stream } from 'effect'

import {
  agentLoopLayer,
  assistantText,
  hold,
  loopLayer,
  parkedRun,
  responseEnded,
  runWithLoop,
  savedRun,
  scriptedProvider,
  stop,
  stubModel,
  submitAndRead,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ProviderError } from './model-provider.ts'
import { ParentThreads } from './parent-threads.ts'
import { ThreadStoreError } from './thread-store-error.ts'
import { ThreadStore } from './thread-store.ts'

const first = CompactionId.make('first')
const second = CompactionId.make('second')
const long = `long answer ${'x'.repeat(4000)}`

const answerLong = () => Stream.make(assistantText(long), responseEnded())
const answerShort = () => Stream.make(assistantText('short answer'), responseEnded())

const provider = (scripts: Parameters<typeof scriptedProvider>[0]) =>
  scriptedProvider(scripts, [{ ...stubModel, contextWindow: 8192 }])

const compact = (compaction = first) =>
  Effect.flatMap(AgentLoop, (loop) => loop.compact(thread, compaction))

const history = Effect.flatMap(ThreadStore, (store) => store.read(thread))

const compactionEvents = (events: ReadonlyArray<ThreadEvent>) =>
  events.flatMap((event) => {
    switch (event._tag) {
      case 'CompactionRequested':
        return [`requested ${event.compaction}`]
      case 'CompactionEnded':
        return [`${event.status} ${event.compaction}`]
      case 'HistoryCompacted':
        return [event.reason]
      case 'RunEnded':
      case 'RunCancelled':
      case 'RunPaused':
        return [event._tag]
      default:
        return []
    }
  })

const conversed = Effect.andThen(submitAndRead('first request'), submitAndRead('second request'))

test('an idle thread compacts at once, and the next model request carries the summary', async () => {
  const scripted = provider([answerLong, answerShort, stop])

  const { receipt, events } = await runWithLoop(
    scripted.layer,
    [],
    Effect.gen(function* () {
      yield* conversed

      const receipt = yield* compact()

      return { receipt, events: yield* submitAndRead('third request') }
    }),
  )

  const sent = JSON.stringify(scripted.requestAt(2).messages)
  const ended = events.find((event) => event._tag === 'CompactionEnded')

  expect(receipt).toBe('Compacted')

  expect(compactionEvents(events)).toEqual([
    'RunEnded',
    'RunEnded',
    'requested first',
    'Requested',
    'Compacted first',
    'RunEnded',
  ])

  expect(scripted.requests).toHaveLength(3)
  expect(sent).toContain('# Compacted history')
  expect(sent).toContain('first request')
  expect(sent).not.toContain(long)
  expect(ended?.tokens?.after).toBeLessThan(ended?.tokens?.before ?? 0)
})

test('a repeated request returns its saved result, and a later one finds nothing to compact', async () => {
  const scripted = provider([answerLong, answerShort])

  const { receipts, events, empty } = await runWithLoop(
    scripted.layer,
    [],
    Effect.gen(function* () {
      const empty = yield* Effect.flatMap(AgentLoop, (loop) =>
        loop.compact(ThreadId.make('empty'), first),
      )

      yield* conversed

      const receipts = yield* Effect.all([compact(), compact(), compact(second)], {
        concurrency: 'unbounded',
      })

      return { empty, receipts, events: yield* history }
    }),
  )

  expect(empty).toBe('NothingToCompact')
  expect(receipts).toEqual(['Compacted', 'Compacted', 'NothingToCompact'])

  expect(compactionEvents(events).slice(2)).toEqual([
    'requested first',
    'Requested',
    'Compacted first',
    'requested second',
    'NothingToCompact second',
  ])
})

const streaming = <A, E>(
  finish: (release: Deferred.Deferred<void>) => Effect.Effect<A, E, AgentLoop | ThreadStore>,
) => {
  const ready = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const scripted = provider([
    answerLong,
    () =>
      Stream.concat(
        Stream.drain(Stream.fromEffect(Deferred.succeed(ready, undefined))),
        Stream.unwrap(Effect.as(Deferred.await(release), answerShort())),
      ),
  ])

  return runWithLoop(
    scripted.layer,
    [],
    Effect.gen(function* () {
      yield* submitAndRead('first request')

      const run = yield* Effect.forkChild(submitAndRead('second request'))

      yield* Deferred.await(ready)

      const receipts = yield* Effect.all([compact(), compact(second)], {
        concurrency: 'unbounded',
      })

      yield* finish(release)

      yield* Fiber.await(run)

      return { receipts, events: compactionEvents(yield* history).slice(1) }
    }),
  )
}

test('requests from two windows during a run make one compaction when the run ends', async () => {
  expect(await streaming((release) => Deferred.succeed(release, undefined))).toEqual({
    receipts: ['Queued', 'Queued'],
    events: ['requested first', 'RunEnded', 'Requested', 'Compacted first'],
  })
})

test('stopping the run stops the compaction that waits for it', async () => {
  expect(await streaming(() => Effect.flatMap(AgentLoop, (loop) => loop.cancel(thread)))).toEqual({
    receipts: ['Queued', 'Queued'],
    events: ['requested first', 'RunCancelled', 'Stopped first'],
  })
})

test('a run that waits for an answer refuses the request and saves nothing', async () => {
  const scripted = provider([])

  const result = await runWithLoop(
    scripted.layer,
    [],
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* store.appendBatch(thread, [
        ...parkedRun({}),
        {
          _tag: 'QuestionAsked',
          runId: savedRun,
          toolCallId: ToolCallId.make('ask'),
          questions: [legacyQuestion('Continue?', [])],
        },
      ])

      const before = yield* history
      const receipt = yield* compact()

      return { receipt, added: (yield* history).length - before.length }
    }),
  )

  expect(result).toEqual({ receipt: 'WaitingForAnswer', added: 0 })
})

test('a run paused by a usage limit compacts now and continues from the summary', async () => {
  const scripted = provider([
    answerLong,
    answerShort,
    () =>
      Stream.fail(
        new ProviderError({
          reason: 'UsageLimitReached',
          message: 'Limited.',
          retryAfter: Duration.hours(1),
        }),
      ),
    stop,
  ])

  const { receipt, events } = await runWithLoop(
    scripted.layer,
    [],
    Effect.gen(function* () {
      yield* conversed

      yield* Effect.exit(submitAndRead('third request'))

      const receipt = yield* compact()
      const loop = yield* AgentLoop

      yield* loop.run(thread)

      return { receipt, events: yield* history }
    }),
  )

  const sent = JSON.stringify(scripted.requestAt(3).messages)

  expect(receipt).toBe('Compacted')

  expect(compactionEvents(events).slice(2)).toEqual([
    'RunPaused',
    'requested first',
    'Requested',
    'Compacted first',
    'RunEnded',
  ])

  expect(sent).toContain('# Compacted history')
  expect(sent).toContain('third request')
  expect(sent).not.toContain(long)
})

test('a request saved before a restart compacts when the recovered run ends', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-compact-' })
    const database = join(directory, 'threads.sqlite')
    const ready = Deferred.makeUnsafe<void>()

    const before = provider([answerLong, () => hold(ready)])

    yield* Effect.gen(function* () {
      yield* submitAndRead('first request')

      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'second request', 'Interrupt', InputId.make('second'))

      const run = yield* Effect.forkChild(loop.run(thread))

      yield* Deferred.await(ready)

      expect(yield* compact()).toBe('Queued')

      yield* Fiber.interrupt(run)
    }).pipe(Effect.provide(loopLayer(before.layer, [], database)))

    const after = provider([answerShort])

    const events = yield* Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.run(thread)

      return yield* history
    }).pipe(Effect.provide(loopLayer(after.layer, [], database)))

    expect(compactionEvents(events).slice(1)).toEqual([
      'requested first',
      'RunEnded',
      'Requested',
      'Compacted first',
    ])
  }).pipe(
    Effect.scoped,
    Effect.provide(BunServices.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a parent history that cannot be read ends the request as failed', () =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    yield* store.appendBatch(thread, [...parkedRun({}), { _tag: 'RunEnded', runId: savedRun }])

    expect(yield* compact()).toBe('Failed')

    expect(compactionEvents(yield* history)).toEqual([
      'RunEnded',
      'requested first',
      'Failed first',
    ])
  }).pipe(
    Effect.provide(
      agentLoopLayer({
        provider: provider([]).layer,
        settings: {
          model: 'stub',
          thinking: 'low',
          speed: 'fast',
          systemPrompt: 'Fixture prompt',
          inherited: { from: ThreadId.make('parent'), through: 3 },
        },
      }).pipe(
        Layer.provide(
          Layer.succeed(ParentThreads, {
            history: () =>
              Effect.fail(new ThreadStoreError({ operation: 'read', cause: 'Fixture failure.' })),
            lastRun: () => Effect.succeed(undefined),
            status: () => Effect.die('Unused'),
          }),
        ),
      ),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
