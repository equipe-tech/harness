import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Schema, Stream, TxReentrantLock } from 'effect'

import {
  exec,
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  stop as endResponse,
  testTool,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { delayedReply } from './database-reply.fixture.ts'
import { recoverRun } from './run-recovery.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { makeToolPipeline } from './tool-pipeline.ts'
import { defineTool, ToolFailure, ToolRegistry, ToolWorkingDirectory } from './tool-registry.ts'
import type { ToolLockMode } from './tool-registry.ts'

const runId = RunId.make('run')
const toolCallId = ToolCallId.make('call')
const invocation = { _tag: 'ToolCall', toolCallId, name: 'work', arguments: {} } as const
const responseId = ResponseId.make('response')

const fork = Effect.forkChild({ startImmediately: true })

const openDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const delay = yield* delayedReply

  const saved = () => {
    using reader = new Database(filename, { readonly: true })

    return reader
      .query("SELECT json_extract(payload, '$._tag') FROM thread_events ORDER BY sequence")
      .values()
      .flat()
  }

  return { filename, delay, saved, workers: threadDatabaseWorkers(filename, delay.start) }
})

const setup = Effect.fnUntraced(function* (lockMode: ToolLockMode = 'none') {
  const store = yield* ThreadStore
  const cancel = yield* Deferred.make<void>()
  const stop = yield* Deferred.make<void>()
  const run = { id: runId, cancel, lock: yield* TxReentrantLock.make() }
  let ran = 0

  const tool = defineTool({
    name: 'work',
    description: 'Record one effect.',
    lockMode,
    yieldOnStop: true,
    inputSchema: Schema.Struct({ path: Schema.optionalKey(Schema.String) }),
    outputSchema: Schema.Json,
    run: () => Effect.sync(() => ++ran),
  })

  const { open } = makeToolPipeline(
    store,
    ToolRegistry.make([tool]),
    ToolWorkingDirectory.fixed('/fixture'),
  )

  return {
    store,
    run,
    stop,
    ran: () => ran,
    open: (call: Parameters<typeof open>[2] = invocation) =>
      open(thread, run, call, responseId, Effect.succeed, stop),
  }
})

const runTest = <A, E>(
  program: (
    database: Effect.Success<typeof openDatabase>,
  ) => Effect.Effect<A, E, ThreadStore | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const database = yield* openDatabase

    return yield* program(database).pipe(
      Effect.provide(ThreadStore.sqlite(database.filename)),
      Effect.provide(database.workers),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('one commit records a closed call with its start while its response is still open', async () => {
  const ran = Deferred.makeUnsafe<void>()

  const saved = await runTest(({ filename, delay, saved }) => {
    const provider = scriptedProvider([
      () =>
        Stream.fromEffect(
          Effect.sync(() => {
            delay.hold('Append')

            return exec('call', 'await tools.mark({})')
          }),
        ).pipe(
          Stream.concat(
            Stream.fromEffect(Deferred.await(ran).pipe(Effect.as(responseEnded('ToolUse')))),
          ),
        ),
      endResponse,
    ])

    const mark = testTool('mark', { lockMode: 'shared', run: () => Effect.as(signal(ran), null) })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'mark once', 'Interrupt')

      const running = yield* fork(loop.run(thread))
      const deliver = yield* delay.next
      const beforeReceipt = { saved: saved(), ran: Deferred.isDoneUnsafe(ran) }

      deliver()

      yield* Fiber.join(running)

      return { beforeReceipt, all: saved() }
    }).pipe(Effect.provide(loopLayer(provider.layer, [mark], filename)))
  })

  expect(saved.beforeReceipt).toEqual({
    saved: ['InputQueued', 'InputAccepted', 'ItemCompleted', 'ToolCallStarted'],
    ran: false,
  })

  expect(saved.all.filter((tag) => tag === 'ItemCompleted')).toHaveLength(1)
  expect(saved.all.filter((tag) => tag === 'ToolCallFinished')).toHaveLength(2)
})

test('a call ID repeated in one response records and runs only the first call', async () => {
  let marks = 0

  const { failure, saved } = await runTest(({ filename, saved }) => {
    const call = exec('call', 'await tools.mark({})')
    const provider = scriptedProvider([() => Stream.make(call, call, responseEnded('ToolUse'))])

    const mark = testTool('mark', {
      lockMode: 'shared',
      run: () => Effect.sync(() => ++marks),
    })

    return Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'mark once', 'Interrupt')

      const failure = yield* Effect.flip(loop.run(thread))

      return { failure, saved: saved() }
    }).pipe(Effect.provide(loopLayer(provider.layer, [mark], filename)))
  })

  expect(failure).toMatchObject({ _tag: 'ProviderError', reason: 'DuplicateToolCall' })
  expect(marks).toBe(1)

  expect(saved).toEqual([
    'InputQueued',
    'InputAccepted',
    'ItemCompleted',
    'ToolCallStarted',
    'CellStarted',
    'ToolCallStarted',
    'ToolCallFinished',
    'CellEnded',
    'ToolCallFinished',
    'RunPaused',
  ])
})

test.each([
  { arrives: 'nothing', outcome: { _tag: 'Completed', content: 1 }, runs: 1 },
  { arrives: 'cancel', outcome: { _tag: 'Cancelled' }, runs: 0 },
  { arrives: 'stop', outcome: { _tag: 'Cancelled' }, runs: 0 },
] as const)(
  'a call waits for its receipt and settles once when $arrives arrives first',
  async ({ arrives, outcome, runs }) => {
    const observed = await runTest(({ delay, saved }) =>
      Effect.gen(function* () {
        const { store, run, stop, ran, open } = yield* setup()

        yield* store.read(thread)

        delay.hold('Append')

        const opening = yield* fork(open())
        const deliver = yield* delay.next
        const beforeReceipt = { saved: saved(), opened: opening.pollUnsafe() !== undefined }

        if (arrives !== 'nothing') {
          yield* signal(arrives === 'cancel' ? run.cancel : stop)
        }

        deliver()

        yield* Effect.flatten(Fiber.join(opening))

        return { beforeReceipt, ran: ran(), events: yield* store.read(thread) }
      }),
    )

    expect(observed.beforeReceipt).toEqual({
      saved: ['ItemCompleted', 'ToolCallStarted'],
      opened: false,
    })

    expect(observed.ran).toBe(runs)

    expect(observed.events).toMatchObject([
      { sequence: 1, _tag: 'ItemCompleted' },
      { sequence: 2, _tag: 'ToolCallStarted', toolCallId },
      { sequence: 3, _tag: 'ToolCallFinished', toolCallId, outcome },
    ])
  },
)

test.each([
  { when: 'the run is cancelled', cancelled: true, outcome: { _tag: 'Cancelled' } },
  {
    when: 'its arguments are invalid',
    call: { ...invocation, arguments: { path: 42 } },
    outcome: { _tag: 'Failed', message: expect.stringMatching(/^Invalid arguments for work:/) },
  },
  {
    when: 'its tool is unknown',
    call: { ...invocation, name: 'missing' },
    outcome: { _tag: 'Failed', message: 'Unknown tool: missing' },
  },
])('a call has no start when $when', async ({ cancelled, call, outcome }) => {
  const { events, ran } = await runTest(() =>
    Effect.gen(function* () {
      const { store, run, ran, open } = yield* setup()

      if (cancelled) {
        yield* signal(run.cancel)
      }

      yield* Effect.flatten(open(call))

      return { events: yield* store.read(thread), ran: ran() }
    }),
  )

  expect(ran).toBe(0)

  expect(events).toMatchObject([
    { _tag: 'ItemCompleted' },
    { _tag: 'ToolCallFinished', toolCallId, outcome },
  ])
})

test('a call that needs the run lock records its item before it waits', async () => {
  const observed = await runTest(({ saved }) =>
    Effect.gen(function* () {
      const { run, ran, open } = yield* setup('shared')

      const { running, waiting } = yield* TxReentrantLock.withWriteLock(
        run.lock,
        Effect.gen(function* () {
          const running = yield* fork(yield* open())

          return { running, waiting: { saved: saved(), ran: ran() } }
        }),
      )

      yield* Fiber.join(running)

      return { waiting, saved: saved(), ran: ran() }
    }),
  )

  expect(observed).toEqual({
    waiting: { saved: ['ItemCompleted'], ran: 0 },
    saved: ['ItemCompleted', 'ToolCallStarted', 'ToolCallFinished'],
    ran: 1,
  })
})

test('a rejected start leaves neither the closed call nor an effect', async () => {
  const observed = await runTest(({ filename }) =>
    Effect.gen(function* () {
      const { store, ran, open } = yield* setup()

      yield* store.read(thread)

      using sqlite = new Database(filename)

      sqlite.run(`
        CREATE TRIGGER reject_start BEFORE INSERT ON thread_events
        WHEN json_extract(NEW.payload, '$._tag') = 'ToolCallStarted'
        BEGIN SELECT RAISE(ABORT, 'start rejected'); END
      `)

      const failure = yield* Effect.flip(open())

      return { failure, events: yield* store.read(thread), ran: ran() }
    }),
  )

  expect(observed.failure).toMatchObject({ _tag: 'ThreadStoreError', operation: 'append' })
  expect(observed.events).toEqual([])
  expect(observed.ran).toBe(0)
})

test('custom preparation sees the durable item and can deny a lock-free tool before it starts', async () => {
  const result = await runTest(({ saved }) =>
    Effect.gen(function* () {
      const { store, run, stop } = yield* setup()
      const seen: Array<ReadonlyArray<unknown>> = []
      const tool = testTool('work', { lockMode: 'none', run: () => Effect.die('Denied') })

      const registry = ToolRegistry.make([
        {
          ...tool,
          prepare: () =>
            Effect.gen(function* () {
              seen.push(saved())

              return yield* new ToolFailure({ message: 'Denied' })
            }),
        },
      ])

      const { open } = makeToolPipeline(store, registry, ToolWorkingDirectory.fixed('/fixture'))

      const outcome = yield* Effect.flatten(
        open(thread, run, invocation, responseId, Effect.succeed, stop),
      )

      return { outcome, seen, events: saved() }
    }),
  )

  expect(result).toEqual({
    outcome: { _tag: 'Failed', message: 'Denied' },
    seen: [['ItemCompleted']],
    events: ['ItemCompleted', 'ToolCallFinished'],
  })
})

test('an effectful decoder waits for the item and can fail without starting the call', async () => {
  const result = await runTest(({ saved }) =>
    Effect.gen(function* () {
      const { store, run, stop } = yield* setup()
      const seen: Array<ReadonlyArray<unknown>> = []

      const inputSchema = Schema.Struct({}).pipe(
        Schema.middlewareDecoding(() =>
          Effect.gen(function* () {
            seen.push(saved())

            return yield* Effect.die('Decoder failed')
          }),
        ),
      )

      const tool = defineTool({
        name: 'work',
        description: 'Fail before dispatch.',
        lockMode: 'none',
        inputSchema,
        outputSchema: Schema.Json,
        run: () => Effect.die('Unexpected invocation'),
      })

      const { open } = makeToolPipeline(
        store,
        ToolRegistry.make([tool]),
        ToolWorkingDirectory.fixed('/fixture'),
      )

      const outcome = yield* Effect.flatten(
        open(thread, run, invocation, responseId, Effect.succeed, stop),
      )

      return { outcome, seen, events: saved() }
    }),
  )

  expect(result).toEqual({
    outcome: { _tag: 'Failed', message: 'Tool execution failed' },
    seen: [['ItemCompleted']],
    events: ['ItemCompleted', 'ToolCallFinished'],
  })
})

test('a partial receipt cannot release a tool even when both rows are durable', async () => {
  const result = await runTest(({ saved }) =>
    Effect.gen(function* () {
      const { store, run, stop } = yield* setup()
      let ran = false

      const tool = testTool('work', {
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
        ToolWorkingDirectory.fixed('/fixture'),
      )

      const failure = yield* Effect.flip(
        Effect.flatten(open(thread, run, invocation, responseId, Effect.succeed, stop)),
      )

      return { failure, ran, events: saved() }
    }),
  )

  expect(result.failure).toMatchObject({ _tag: 'ThreadStoreError', operation: 'append' })
  expect(result.ran).toBe(false)
  expect(result.events).toEqual(['ItemCompleted', 'ToolCallStarted'])
})

test('an interrupted opening leaves the queue, and one already sent recovers without running', async () => {
  const observed = await runTest(({ filename, delay, saved }) =>
    Effect.gen(function* () {
      const { store, ran, open } = yield* setup()
      const server = yield* serverDatabase(filename)

      if (!server) {
        return yield* Effect.die('Missing database')
      }

      yield* store.read(thread)

      const leaving = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* server.writer.sql.reserve

          return yield* fork(Fiber.interrupt(yield* fork(open())))
        }),
      )

      yield* Fiber.join(leaving)

      const queued = saved()

      delay.hold('Append')

      const opening = yield* fork(open())
      const deliver = yield* delay.next
      const interrupting = yield* fork(Fiber.interrupt(opening))

      deliver()

      yield* Fiber.join(interrupting)

      const recovered = yield* recoverRun(store, thread, yield* store.read(thread))

      return { queued, recovered, saved: saved(), ran: ran() }
    }),
  )

  expect(observed.queued).toEqual([])

  expect(observed.recovered).toMatchObject([
    { _tag: 'ToolCallFinished', toolCallId, outcome: { _tag: 'InterruptedByRestart' } },
  ])

  expect(observed.saved).toEqual(['ItemCompleted', 'ToolCallStarted', 'ToolCallFinished'])
  expect(observed.ran).toBe(0)
})
