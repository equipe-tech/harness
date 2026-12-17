import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  PubSub,
  Schema,
  Semaphore,
  Stream,
  TxReentrantLock,
} from 'effect'
import type { Scope } from 'effect'
import { TestClock } from 'effect/testing'

import { toolCall } from './agent-loop.fixture.ts'
import { makeResponseRunner } from './run-response.ts'
import type { TextDelta } from './run-response.ts'
import { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { defineTool, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'
import type { ToolContext, ToolOutput, ToolStop, ToolStopped } from './tool-registry.ts'

const invokeNested = (output: (path: string, context: ToolContext) => ToolOutput) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const registry = yield* ToolRegistry
    const cwd = yield* ToolWorkingDirectory
    const lock = yield* TxReentrantLock.make()
    const cancel = yield* Deferred.make<void>()
    const execute = makeToolPipeline(store, registry, cwd)

    const result = yield* execute(
      ThreadId.make('worker'),
      { id: RunId.make('run'), lock, cancel },
      {
        name: 'nested',
        toolCallId: ToolCallId.make('cell-call'),
        arguments: { path: 'output.txt' },
      },
    )

    return { result, events: yield* store.read(ThreadId.make('worker')) }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ToolRegistry.layer([
          defineTool({
            name: 'nested',
            description: 'Return fixture output.',
            outputSchema: Schema.Json,
            inputSchema: Schema.Struct({ path: Schema.String }),
            lockMode: 'none',
            run: ({ path }, context) => Effect.succeed(output(path, context)),
          }),
        ]),
        Layer.succeed(ToolWorkingDirectory, {
          forThread: (threadId) => Effect.sync(() => `/fixture/${threadId}`),
        }),
        ThreadStore.sqlite(':memory:'),
      ),
    ),
  )

test('runs a nested invocation without a response item or direct output projection', async () => {
  const content = 'complete\n'.repeat(10_000)

  const { result, events } = await Effect.runPromise(
    invokeNested((path, context) => ({ path, content, ...context })),
  )

  expect(result).toEqual({
    _tag: 'Completed',
    content: {
      content,
      path: 'output.txt',
      threadId: 'worker',
      runId: 'run',
      toolCallId: 'cell-call',
      workingDirectory: '/fixture/worker',
    },
  })

  expect(events.map(({ _tag }) => _tag)).toEqual(['ToolCallStarted', 'ToolCallFinished'])

  expect(events).toMatchObject([
    { runId: 'run', toolCallId: 'cell-call' },
    { runId: 'run', toolCallId: 'cell-call', outcome: result },
  ])
})

test('returns all oversized nested text without creating a spill file', async () => {
  const content = 'complete\n'.repeat(10_000)

  const directory = await mkdtemp(join(tmpdir(), 'harness-nested-output-'))

  try {
    const { result } = await Effect.runPromise(
      invokeNested(() => content).pipe(
        Effect.provide(ToolOutputSpill.layer(directory).pipe(Layer.provide(BunServices.layer))),
      ),
    )

    expect(result).toEqual({ _tag: 'Completed', content })

    expect(await readdir(directory)).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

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

test('cancels a queued yield-enabled call while the exclusive lock stays held', async () => {
  const events = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const prepared = yield* Deferred.make<void>()
      const tool = yielding(() => Effect.die('Queued call must not start'))

      const execute = makeToolPipeline(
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

      const execute = makeToolPipeline(store, ToolRegistry.make([tool]), directories)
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

      const execute = makeToolPipeline(store, ToolRegistry.make([tool]), directories)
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

      const execute = makeToolPipeline(failingStore, ToolRegistry.make([tool]), directories)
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

test('keeps provider EOF visible when a settling interrupt yields a tool', async () => {
  const { settled, events } = await runPipelineTest(
    Effect.gen(function* () {
      const { store, run, directories } = yield* setup
      const stop = yield* Deferred.make<void>()
      const committed = yield* Deferred.make<void>()
      const done = yield* Deferred.make<void>()
      const deltas = yield* PubSub.unbounded<TextDelta>()

      const tool = yielding((control) =>
        control
          .commit(() => Deferred.succeed(committed, undefined))
          .pipe(Effect.andThen(control.requested)),
      )

      const registry = ToolRegistry.make([tool])
      const execute = makeToolPipeline(store, registry, directories)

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
        deltas,
        () => Effect.void,
      )

      const settled = yield* runner(
        {
          _tag: 'Streaming',
          run: { ...run, done, callIds: new Set() },
          pendingWorkers: new Set(),
          stop,
          compactedForOverflow: false,
          withheldForRejection: false,
          retries: 0,
          startAt: 0,
          executeCall: execute,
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
        },
        Semaphore.makeUnsafe(1),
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
