import { expect, test } from 'bun:test'

import { BunServices } from '@effect/platform-bun'
import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import {
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schema,
  Semaphore,
  Stream,
  TxReentrantLock,
} from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { testTool, toolCall } from './agent-loop.fixture.ts'
import { makeResponseRunner } from './run-response.ts'
import type { Streaming } from './run-response.ts'
import { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'
import type { ToolOutput, ToolStop, ToolStopped } from './tool-registry.ts'

const thread = ThreadId.make('stop-thread')
const invocation = { name: 'yielding', toolCallId: ToolCallId.make('yielding'), arguments: {} }

const yielding = (run: (stop: ToolStop) => Effect.Effect<ToolOutput, ToolStopped>) =>
  defineTool({
    name: invocation.name,
    description: 'Yield after committing a fixture operation.',
    lockMode: 'exclusive',
    yieldOnStop: true,
    outputSchema: Schema.Json,
    inputSchema: Schema.Struct({}),
    run: (_args, _context, stop) => (stop ? run(stop) : Effect.die('Expected a stop control')),
  })

const setup = Effect.gen(function* () {
  const store = yield* ThreadStore
  const lock = yield* TxReentrantLock.make()
  const cancel = yield* Deferred.make<void>()

  return {
    store,
    run: { id: RunId.make('run'), lock, cancel },
    directories: ToolWorkingDirectory.of({ forThread: () => Effect.succeed('/fixture') }),
  }
})

const runPipelineTest = <A, E>(effect: Effect.Effect<A, E, ThreadStore | Scope.Scope>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.scoped,
      Effect.provide(ThreadStore.sqlite(':memory:')),
      Effect.timeout('30 seconds'),
    ),
  )

test('returns an oversized result unchanged and writes no file when the call has no projection', async () => {
  const content = 'complete\n'.repeat(10_000)

  const saved = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const registry = ToolRegistry.make([yielding(() => Effect.succeed(content))])

      const result = yield* makeToolPipeline(store, registry, directories)
        .execute(thread, run, invocation)
        .pipe(Effect.provide(ToolOutputSpill.layer(directory)))

      return { result, files: yield* fs.readDirectory(directory) }
    }).pipe(Effect.provide(BunServices.layer)),
  )

  expect(saved).toEqual({ result: { _tag: 'Completed', content }, files: [] })
})

test('cancels a queued yield-enabled call while the exclusive lock stays held', async () => {
  const events = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const prepared = yield* Deferred.make<void>()
      const tool = yielding(() => Effect.die('Queued call must not start'))

      const { execute } = makeToolPipeline(
        store,
        ToolRegistry.make([
          {
            ...tool,
            prepare: (input) =>
              tool.prepare(input).pipe(Effect.tap(() => Deferred.succeed(prepared, undefined))),
          },
        ]),
        directories,
      )

      return yield* TxReentrantLock.withWriteLock(
        run.lock,
        Effect.gen(function* () {
          const call = yield* Effect.forkScoped(execute(thread, run, invocation))

          yield* Deferred.await(prepared)

          yield* Deferred.succeed(run.cancel, undefined)

          yield* Fiber.join(call)

          return yield* store.read(thread)
        }),
      )
    }),
  )

  expect(events).toEqual([
    {
      _tag: 'ToolCallFinished',
      sequence: 1,
      recordedAt: expect.any(Number),
      runId: RunId.make('run'),
      toolCallId: invocation.toolCallId,
      outcome: { _tag: 'Cancelled' },
    },
  ])
})

test('cancels preparation before the commit boundary', async () => {
  const events = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const preparing = yield* Deferred.make<void>()

      const tool = yielding((control) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(preparing, undefined)

          yield* control.requested

          return yield* control.commit(() => Effect.succeed('side effect ran'))
        }),
      )

      const { execute } = makeToolPipeline(store, ToolRegistry.make([tool]), directories)
      const call = yield* Effect.forkScoped(execute(thread, run, invocation))

      yield* Deferred.await(preparing)

      yield* Deferred.succeed(run.cancel, undefined)

      yield* Fiber.join(call)

      return yield* store.read(thread)
    }),
  )

  expect(events.at(-1)).toMatchObject({ _tag: 'ToolCallFinished', outcome: { _tag: 'Cancelled' } })
})

test('returns the committed result and tells the tool it was cancelled', async () => {
  const events = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const committed = yield* Deferred.make<void>()
      const stop = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const tool = yielding((control) =>
        Effect.gen(function* () {
          yield* control.commit(() => Deferred.succeed(committed, undefined))

          return yield* control.requested.pipe(Effect.tap(() => Deferred.await(release)))
        }),
      )

      const { execute } = makeToolPipeline(store, ToolRegistry.make([tool]), directories)
      const call = yield* Effect.forkScoped(execute(thread, run, invocation, undefined, stop))

      yield* Deferred.await(committed)

      yield* Deferred.succeed(run.cancel, undefined)

      yield* TestClock.adjust(0)

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(call)

      return yield* store.read(thread)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(events.at(-1)).toMatchObject({
    _tag: 'ToolCallFinished',
    outcome: { _tag: 'Completed', content: 'Cancel' },
  })
})

test('discards an unpublished resource when recording the tool result fails', async () => {
  const { result, released } = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const resource = new Set<string>()

      const tool = yielding((control) =>
        control.commit(
          () => {
            resource.add('session')

            return Effect.succeed('session')
          },
          (handle) =>
            Effect.sync(() => {
              resource.delete(handle)
            }),
        ),
      )

      const failingStore = ThreadStore.of({
        ...store,
        append: (threadId, event) =>
          event._tag === 'ToolCallFinished'
            ? Effect.fail(new ThreadStoreError({ operation: 'append', cause: 'write refused' }))
            : store.append(threadId, event),
      })

      const { execute } = makeToolPipeline(failingStore, ToolRegistry.make([tool]), directories)
      const result = yield* Effect.result(execute(thread, run, invocation))

      return { result, released: resource.size === 0 }
    }),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ThreadStoreError', operation: 'append' },
  })

  expect(released).toBe(true)
})

const streaming = (
  { run, directories, store }: Effect.Success<typeof setup>,
  registry: ToolRegistry['Service'],
  gate: Semaphore.Semaphore,
  stop: Deferred.Deferred<void>,
): Streaming => {
  const { open } = makeToolPipeline(store, registry, directories)
  const done = Deferred.makeUnsafe<void>()

  return {
    _tag: 'Streaming',
    run: { ...run, done, callIds: new Set<ToolCallId>() },
    gate,
    pendingWorkers: new Set<ThreadId>(),
    waitingForThread: false,
    stop,
    compactedForOverflow: false,
    withheldForRejection: false,
    retries: 0,
    startAt: 0,
    openCall: open,
    refresh: Effect.die('unexpected refresh'),
    request: {
      threadId: thread,
      runId: run.id,
      responseId: ResponseId.make('response'),
      model: 'fixture',
      systemPrompt: 'Fixture',
      thinking: 'off',
      speed: 'standard',
      account: Option.none(),
      messages: [],
      tools: registry.definitions,
    },
  }
}

test('keeps provider EOF visible when a settling interrupt yields a tool', async () => {
  const { settled, events } = await runPipelineTest(
    Effect.gen(function* () {
      const fixture = yield* setup
      const { store } = fixture
      const stop = yield* Deferred.make<void>()
      const committed = yield* Deferred.make<void>()

      const tool = yielding((control) =>
        control
          .commit(() => Deferred.succeed(committed, undefined))
          .pipe(Effect.andThen(control.requested)),
      )

      const registry = ToolRegistry.make([tool])

      const { streamResponse: runner } = makeResponseRunner(
        store,
        {
          models: [],
          stream: () =>
            Stream.make(toolCall('yielding')).pipe(
              Stream.concat(Stream.fromEffect(Deferred.await(committed)).pipe(Stream.drain)),
            ),
        },
        Effect.succeed,
        () => Effect.void,
      )

      const settled = yield* runner(
        streaming(fixture, registry, Semaphore.makeUnsafe(1), stop),
        Deferred.succeed(stop, undefined).pipe(Effect.asVoid),
      )

      return { settled, events: yield* store.read(thread) }
    }),
  )

  expect(settled).toMatchObject({ ended: Option.none(), interrupted: false, toolsRan: true })

  expect(events.at(-1)).toMatchObject({
    _tag: 'ToolCallFinished',
    outcome: { _tag: 'Completed', content: 'Interrupt' },
  })
})

test('a partial receipt cannot release a tool even when both rows are durable', async () => {
  const result = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const stop = yield* Deferred.make<void>()
      const responseId = ResponseId.make('response')
      let ran = false

      const tool = testTool('yielding', {
        lockMode: 'none',
        run: () => Effect.sync(() => (ran = true)),
      })

      const { open } = makeToolPipeline(
        ThreadStore.of({
          ...store,
          appendBatch: (id, events) =>
            Effect.map(store.appendBatch(id, events), (rows) => rows.slice(0, 1)),
        }),
        ToolRegistry.make([tool]),
        directories,
      )

      const failure = yield* Effect.flip(
        Effect.flatten(
          open(
            thread,
            run,
            { ...invocation, _tag: 'ToolCall' },
            responseId,
            Effect.succeed,
            stop,
            Semaphore.makeUnsafe(1),
          ),
        ),
      )

      return { failure, ran, events: (yield* store.read(thread)).map(({ _tag }) => _tag) }
    }),
  )

  expect(result.failure).toMatchObject({ _tag: 'ThreadStoreError', operation: 'append' })
  expect(result.ran).toBe(false)
  expect(result.events).toEqual(['ItemCompleted', 'ToolCallStarted'])
})

test('an unknown direct call leaves the gate available while persisting its item', async () => {
  const observed = await runPipelineTest(
    Effect.gen(function* () {
      const fixture = yield* setup
      const gate = Semaphore.makeUnsafe(1)
      const permits: Array<boolean> = []

      const store = ThreadStore.of({
        ...fixture.store,
        append: (id, event) =>
          Effect.gen(function* () {
            if (event._tag === 'ItemCompleted') {
              permits.push(Option.isSome(yield* gate.withPermitsIfAvailable(1)(Effect.void)))
            }

            return yield* fixture.store.append(id, event)
          }),
      })

      const { streamResponse } = makeResponseRunner(
        store,
        { models: [], stream: () => Stream.make(toolCall('missing')) },
        Effect.succeed,
        () => Effect.void,
      )

      yield* streamResponse(
        streaming({ ...fixture, store }, ToolRegistry.make([]), gate, Deferred.makeUnsafe<void>()),
        Effect.void,
      )

      return permits
    }),
  )

  expect(observed).toEqual([true])
})
