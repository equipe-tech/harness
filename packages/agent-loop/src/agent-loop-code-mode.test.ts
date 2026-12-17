import { beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Deferred, Duration, Effect, Fiber, Stream } from 'effect'
import type { Scope } from 'effect'

import {
  handle,
  loopLayer,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import type { HostMessage } from './cell-protocol.ts'
import { CellWorkerFactory } from './cell-runtime.ts'
import { ProviderError } from './model-provider.ts'
import { ThreadStore } from './thread-store.ts'

const withLoop = <A, E>(
  provider: ReturnType<typeof scriptedProvider>,
  tools: Parameters<typeof loopLayer>[1],
  program: Effect.Effect<A, E, AgentLoop | ThreadStore | Scope.Scope>,
  database?: string,
) =>
  Effect.runPromise(
    program.pipe(
      Effect.scoped,
      Effect.provide(loopLayer(provider.layer, tools, database)),
      Effect.timeout('30 seconds'),
    ),
  )

test('yields on input, preserves nested locks and events, and replays only cell output', async () => {
  const readersReady = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const checkpoint = Deferred.makeUnsafe<void>()
  let readers = 0

  const code = [
    'const reads = Promise.all([',
    '  tools.scan({ side: "left" }),',
    '  tools.scan({ side: "right" })',
    ']);',
    'const patch = tools.change({});',
    'await tools.checkpoint({});',
    'text((await reads).length);',
    'await patch;',
  ].join('\n')

  const provider = scriptedProvider([
    () => Stream.make(toolCall('exec', 'cell', { code }), responseEnded('ToolUse')),
    ({ messages }) =>
      Stream.fromEffect(
        signal(release).pipe(Effect.as(toolCall('wait', 'collect', { cell_id: handle(messages) }))),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const scan = testTool('scan', {
    lockMode: 'shared',
    run: () =>
      Effect.gen(function* () {
        readers++

        if (readers === 2) {
          yield* signal(readersReady)
        }

        yield* Deferred.await(release)

        readers--

        return 'private nested result'
      }),
  })

  const change = testTool('change', {
    lockMode: 'exclusive',
    run: () => Effect.sync(() => (readers === 0 ? 'patched' : 'overlapped readers')),
  })

  const marker = testTool('checkpoint', {
    lockMode: 'none',
    run: () => signal(checkpoint).pipe(Effect.as(null)),
  })

  const { beforeRelease, events } = await withLoop(
    provider,
    [scan, change, marker],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Run the cell.', 'Interrupt')

      const run = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(readersReady)

      yield* Deferred.await(checkpoint)

      const beforeRelease = yield* store.read(thread)

      yield* loop.submit(thread, 'Continue the cell.', 'Interrupt')

      yield* Fiber.join(run)

      return { beforeRelease, events: yield* store.read(thread) }
    }),
  )

  const first = provider.requestAt(0)
  const cellId = handle(provider.requestAt(1).messages)
  const replay = provider.requestAt(2).messages

  const nested = events
    .filter((event) => event._tag === 'ToolCallStarted')
    .filter(({ nested }) => nested !== undefined)

  const finished = events
    .filter((event) => event._tag === 'ToolCallFinished')
    .filter(({ nested }) => nested !== undefined)

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.cellDelivery ? [event.cellDelivery] : [],
    ),
  ).toMatchObject([
    { cellId, status: 'Yielded' },
    { cellId, status: 'Collected' },
  ])

  expect(first.tools.map(({ name }) => name)).toEqual(['exec', 'wait', 'ask'])
  expect(first.tools[0]?.description).toContain('tools.change(args:')

  expect(nested).toMatchObject([
    { nested: { cellId, line: 2, name: 'scan', arguments: { side: 'left' } } },
    { nested: { cellId, line: 3, name: 'scan', arguments: { side: 'right' } } },
    { nested: { cellId, line: 5, name: 'change' } },
    { nested: { cellId, line: 6, name: 'checkpoint' } },
  ])

  expect(beforeRelease.filter((event) => event._tag === 'ToolCallStarted' && event.nested)).toEqual(
    nested,
  )

  expect(finished).toHaveLength(4)

  for (const call of nested) {
    const results = finished.filter((event) => event.toolCallId === call.toolCallId)

    expect(results).toHaveLength(1)

    expect(results[0]).toMatchObject({
      nested: { cellId, line: call.nested?.line },
      outcome: { _tag: 'Completed' },
    })

    expect(results[0]?.sequence).toBeGreaterThan(call.sequence)
    expect(JSON.stringify(replay)).not.toContain(call.toolCallId)
  }

  expect(JSON.stringify(replay)).not.toContain('private nested result')

  expect(replay.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'collect',
    outcome: { _tag: 'Completed', content: 'Script completed.\n2\npatched' },
  })
})

test('journals an explicit yield and collects only the rest of the same cell', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const code = [
    '// @exec: {"yield_time_ms":300000}',
    'text("progress");',
    'yield_control();',
    'text("continued");',
    'await tools.hold({})',
  ].join('\n')

  const provider = scriptedProvider([
    () => Stream.make(toolCall('exec', 'start', { code }), responseEnded('ToolUse')),
    ({ messages }) =>
      Stream.fromEffect(
        Deferred.await(entered).pipe(
          Effect.andThen(signal(release)),
          Effect.as(toolCall('wait', 'collect', { cell_id: handle(messages) })),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const hold = testTool('hold', {
    lockMode: 'none',
    run: () => signal(entered).pipe(Effect.andThen(Deferred.await(release)), Effect.as(17)),
  })

  const events = await withLoop(
    provider,
    [hold],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Stream progress.', 'Interrupt')

      yield* loop.run(thread)

      return yield* store.read(thread)
    }),
  )

  const cellId = handle(provider.requestAt(1).messages)
  const results = events.filter((event) => event._tag === 'ToolCallFinished')

  expect(results.filter((event) => !event.nested)).toMatchObject([
    {
      toolCallId: 'start',
      cellDelivery: { cellId, status: 'Yielded' },
      outcome: { _tag: 'Completed', content: `Script running with cell ID ${cellId}\nprogress` },
    },
    {
      toolCallId: 'collect',
      cellDelivery: { cellId, status: 'Collected' },
      outcome: { _tag: 'Completed', content: 'Script completed.\ncontinued\n17' },
    },
  ])

  expect(results.filter((event) => event.nested)).toMatchObject([{ nested: { cellId, line: 5 } }])

  expect(events.filter((event) => event._tag === 'CellEnded')).toMatchObject([
    { cellId, status: 'Completed' },
  ])
})

test('yields a pending wait on interrupt input and returns the same cell ID', async () => {
  const waiting = Deferred.makeUnsafe<void>()
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const requests = scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'cell', { code: '// @exec: {"yield_time_ms":0}\nawait tools.hold({})' }),
        responseEnded('ToolUse'),
      ),
    ({ messages }) =>
      Stream.make(toolCall('wait', 'first-wait', { cell_id: handle(messages) })).pipe(
        Stream.concat(Stream.fromEffect(signal(waiting).pipe(Effect.as(responseEnded('ToolUse'))))),
      ),
    ({ messages }) =>
      Stream.fromEffect(
        signal(release).pipe(
          Effect.as(
            toolCall('wait', 'last-wait', {
              cell_id: handle(messages),
              yield_time_ms: 30_000,
              max_tokens: 1,
              unknown: true,
            }),
          ),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const nested = testTool('hold', {
    lockMode: 'shared',
    run: () =>
      signal(entered).pipe(Effect.andThen(Deferred.await(release)), Effect.as('collected')),
  })

  await withLoop(
    requests,
    [nested],
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'Run a cell.', 'Interrupt')

      const run = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(entered)

      yield* Deferred.await(waiting)

      yield* loop.submit(thread, 'Keep waiting.', 'Interrupt')

      yield* Fiber.join(run)
    }),
  )

  const first = handle(requests.requestAt(1).messages)
  const yielded = handle(requests.requestAt(2).messages)

  expect(yielded).toBe(first)

  expect(requests.requestAt(3).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'last-wait',
    outcome: {
      _tag: 'Completed',
      content: expect.stringMatching(
        /^Script completed\.\nco…ed\n\[Output truncated\. Full output: .+last-wait-.+\.txt\]$/,
      ),
    },
  })
})

test('bounds the nested arguments and results committed by one cell', async () => {
  const code = [
    'const payload = "x".repeat(3 * 1024 * 1024);',
    'await tools.write({ payload });',
    'await tools.write({ payload });',
    'text(await tools.write({ payload }).catch(error => error.message));',
    'text(await tools.read({}).catch(error => error.message));',
  ].join('\n')

  const provider = scriptedProvider([
    () => Stream.make(toolCall('exec', 'bounded', { code }), responseEnded('ToolUse')),
    stop,
  ])

  const write = testTool('write', { lockMode: 'none', run: () => Effect.succeed(null) })

  const read = testTool('read', {
    lockMode: 'none',
    run: () => Effect.succeed('y'.repeat(3 * 1024 * 1024)),
  })

  const events = await withLoop(
    provider,
    [write, read],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Run the bounded cell.', 'Interrupt')

      yield* loop.run(thread)

      return yield* store.read(thread)
    }),
  )

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallStarted' && event.nested ? [event.nested.line] : [],
    ),
  ).toEqual([2, 3, 5])

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.nested ? [event.outcome._tag] : [],
    ),
  ).toEqual(['Completed', 'Completed', 'Failed'])

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    outcome: {
      _tag: 'Completed',
      content: expect.stringContaining('arguments exceed the cell journal budget'),
    },
  })
})

test.each([
  {
    name: 'a second run call',
    failure: new ProviderError({ reason: 'ProviderUnavailable', message: 'Connection lost.' }),
    resume: (loop: AgentLoop['Service']) =>
      Effect.flip(loop.run(thread)).pipe(Effect.andThen(loop.run(thread))),
    retries: 0,
  },
  {
    name: 'a retry',
    failure: new ProviderError({
      reason: 'RateLimited',
      message: 'Fixture rate limit.',
      retryAfter: Duration.zero,
    }),
    resume: (loop: AgentLoop['Service']) => loop.run(thread),
    retries: 1,
  },
])('collects a yielded cell after $name', async ({ failure, resume, retries }) => {
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'pending', {
          code: '// @exec: {"yield_time_ms":0}\nawait tools.hold({})',
        }),
        responseEnded('ToolUse'),
      ),
    () =>
      Stream.fromEffect(Deferred.await(entered)).pipe(
        Stream.drain,
        Stream.concat(Stream.fail(failure)),
      ),
    ({ messages }) =>
      Stream.fromEffect(
        signal(release).pipe(Effect.as(toolCall('wait', 'collect', { cell_id: handle(messages) }))),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const hold = testTool('hold', {
    lockMode: 'exclusive',
    run: () => signal(entered).pipe(Effect.andThen(Deferred.await(release)), Effect.as('retained')),
  })

  const events = await withLoop(
    provider,
    [hold],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Run a cell.', 'Interrupt')

      yield* resume(loop)

      return yield* store.read(thread)
    }),
  )

  expect(events.filter((event) => event._tag === 'ResponseRetryScheduled')).toHaveLength(retries)
  expect(provider.requestAt(2).runId).toBe(provider.requestAt(0).runId)

  expect(provider.requestAt(3).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'collect',
    outcome: { _tag: 'Completed', content: 'Script completed.\nretained' },
  })

  expect(events.filter((event) => event._tag === 'ToolCallFinished' && event.nested)).toMatchObject(
    [{ outcome: { _tag: 'Completed', content: 'retained' } }],
  )
})

test.each([
  {
    reason: 'cancel',
    response: () => Stream.never,
    finish: (loop: AgentLoop['Service']) => loop.cancel(thread),
  },
  { reason: 'run end', response: stop, finish: () => Effect.void },
])(
  'releases all cell slots on $reason and records each nested result once',
  async ({ response, finish }) => {
    const entered = Deferred.makeUnsafe<void>()
    const spinning = Deferred.makeUnsafe<void>()
    const yielded = Deferred.makeUnsafe<void>()
    const code = '// @exec: {"yield_time_ms":0}\nawait tools.hold({})'
    const nextCalls = Array.from({ length: 8 }, (_, index) => `next-${index}`)

    const provider = scriptedProvider([
      () =>
        Stream.make(
          toolCall('exec', 'cell', { code }),
          toolCall('exec', 'busy', {
            code: '// @exec: {"yield_time_ms":0}\ntools.enter({}); while (true) {}',
          }),
          responseEnded('ToolUse'),
        ),
      () =>
        Stream.fromEffect(
          Deferred.await(entered).pipe(
            Effect.andThen(Deferred.await(spinning)),
            Effect.andThen(signal(yielded)),
          ),
        ).pipe(Stream.drain, Stream.concat(response())),
      () =>
        Stream.make(
          ...nextCalls.map((id) => toolCall('exec', id, { code })),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    const hold = testTool('hold', {
      lockMode: 'none',
      run: () => signal(entered).pipe(Effect.andThen(Effect.never)),
    })

    const enter = testTool('enter', {
      lockMode: 'none',
      run: () => signal(spinning).pipe(Effect.as('entered')),
    })

    const events = await withLoop(
      provider,
      [hold, enter],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(thread, 'Start two cells.', 'Interrupt')

        const run = yield* loop.run(thread).pipe(Effect.forkScoped)

        yield* Deferred.await(yielded)

        yield* finish(loop)

        yield* Fiber.join(run)

        yield* loop.submit(thread, 'Reuse all eight cell slots.', 'Interrupt')

        yield* loop.run(thread)

        return yield* store.read(thread)
      }),
    )

    const firstRunId = provider.requestAt(0).runId
    const closedRun = events.filter((event) => 'runId' in event && event.runId === firstRunId)

    const nested = closedRun
      .filter((event) => event._tag === 'ToolCallStarted')
      .filter(({ nested }) => nested)

    const finished = closedRun
      .filter((event) => event._tag === 'ToolCallFinished')
      .filter(({ nested }) => nested)

    expect(nested).toHaveLength(2)
    expect(finished).toHaveLength(2)

    for (const call of nested) {
      expect(finished.filter((event) => event.toolCallId === call.toolCallId)).toHaveLength(1)
    }

    expect(finished).toContainEqual(expect.objectContaining({ outcome: { _tag: 'Cancelled' } }))

    expect(closedRun.filter((event) => event._tag === 'CellEnded')).toMatchObject([
      { status: 'Interrupted' },
      { status: 'Interrupted' },
    ])

    const nextRunId = provider.requestAt(2).runId

    const results = events.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.runId === nextRunId && !event.nested
        ? [{ toolCallId: event.toolCallId, outcome: event.outcome }]
        : [],
    )

    expect(results.sort((a, b) => a.toolCallId.localeCompare(b.toolCallId))).toMatchObject(
      nextCalls.map((toolCallId) => ({
        toolCallId,
        outcome: {
          _tag: 'Completed',
          content: expect.stringContaining('Script running with cell ID '),
        },
      })),
    )
  },
)

test('bounds cancellation when a cell worker never closes and reuses all eight slots', async () => {
  const entered = Deferred.makeUnsafe<void>()
  const waiting = Deferred.makeUnsafe<void>()
  const allStarted = Deferred.makeUnsafe<void>()
  let started = 0

  class UnresponsiveWorker extends Worker {
    terminateRequests = 0

    override postMessage(message: HostMessage) {
      if (message._tag === 'Start') {
        super.postMessage({
          ...message,
          interrupt: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
        })
      }
    }

    override terminate() {
      this.terminateRequests += 1
    }

    finish() {
      this.dispatchEvent(new Event('close'))

      super.terminate()
    }
  }

  let faulted: UnresponsiveWorker | undefined

  const workerFactory = (url: URL) => {
    if (faulted) {
      return new Worker(url, { smol: true })
    }

    faulted = new UnresponsiveWorker(url, { smol: true })

    return faulted
  }

  const lateClose = Effect.sync(() => faulted?.dispatchEvent(new Event('close')))

  const code = '// @exec: {"yield_time_ms":0}\nawait tools.hold({})'

  const provider = scriptedProvider([
    () => Stream.make(toolCall('exec', 'unresponsive', { code }), responseEnded('ToolUse')),
    () => Stream.fromEffect(signal(waiting)).pipe(Stream.drain, Stream.concat(Stream.never)),
    () =>
      Stream.make(
        ...Array.from({ length: 8 }, (_, i) => toolCall('exec', `next-${i}`, { code })),
        responseEnded('ToolUse'),
      ),
    () =>
      Stream.fromEffect(
        Deferred.await(allStarted).pipe(
          Effect.andThen(lateClose),
          Effect.as(toolCall('exec', 'over-capacity', { code })),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const hold = testTool('hold', {
    lockMode: 'none',
    run: () =>
      Effect.suspend(() => {
        started += 1

        if (started === 1) {
          return signal(entered).pipe(Effect.andThen(Effect.never))
        }

        return (started === 9 ? signal(allStarted) : Effect.void).pipe(Effect.andThen(Effect.never))
      }),
  })

  const events = await withLoop(
    provider,
    [hold],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'Start an unresponsive cell.', 'Interrupt')

      const run = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(entered)

      yield* Deferred.await(waiting)

      const cancel = yield* loop.cancel(thread).pipe(Effect.forkScoped)

      const returned = yield* Effect.andThen(Fiber.join(cancel), Fiber.join(run)).pipe(
        Effect.timeoutOption('2 seconds'),
      )

      expect(returned._tag).toBe('Some')
      expect(faulted?.terminateRequests).toBe(1)

      yield* loop.submit(thread, 'Start eight replacement cells.', 'Interrupt')

      yield* loop.run(thread)

      return yield* store.read(thread)
    }).pipe(
      Effect.ensuring(Effect.sync(() => faulted?.finish())),
      Effect.provideService(CellWorkerFactory, workerFactory),
    ),
  )

  const cancelledRunId = provider.requestAt(0).runId
  const nextRunId = provider.requestAt(2).runId

  expect(
    events.filter((event) => event._tag === 'CellEnded' && event.runId === cancelledRunId),
  ).toMatchObject([{ status: 'Interrupted', workerShutdown: 'Abandoned' }])

  expect(
    events.filter(
      (event) => event._tag === 'ToolCallStarted' && event.runId === nextRunId && event.nested,
    ),
  ).toHaveLength(8)

  expect(
    events.find(
      (event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'over-capacity',
    ),
  ).toMatchObject({
    outcome: { _tag: 'Failed', message: 'Script failed: No JavaScript cell workers available.' },
  })
})

const recoverCrashedCell = async () => {
  const directory = await mkdtemp(join(tmpdir(), 'harness-crashed-cell-'))

  const database = join(directory, 'thread.sqlite')
  const marker = join(directory, 'marker')

  try {
    const fixture = new URL('./agent-loop-crash.fixture.ts', import.meta.url)

    const child = Bun.spawn([process.execPath, fixture.pathname, database, marker], {
      stderr: 'inherit',
    })

    await child.exited

    let original = ''

    const provider = scriptedProvider([
      ({ messages }) => {
        original = handle(messages)

        return Stream.make(
          toolCall('wait', 'collect', { cell_id: original }),
          responseEnded('ToolUse'),
        )
      },
      () => {
        const replay = (id: string, replay_code: string) =>
          toolCall('wait', id, { cell_id: original, replay_code })

        return Stream.make(
          replay(
            'recover',
            '[api(), typeof store, typeof load, await tools.read({path:"before.txt"})]',
          ),
          replay('different', 'await tools.read({path:"after.txt"}).catch(() => "wrong")'),
          replay('unused', '42'),
          replay('forbidden', 'await tools["write-marker"]({})'),
          toolCall('wait', 'invalid', { cell_id: original, replay_code: '42', terminate: true }),
          toolCall('wait', 'other', { cell_id: 'unknown', replay_code: '42' }),
          responseEnded('ToolUse'),
        )
      },
      () =>
        Stream.make(
          toolCall('wait', 'pause-replay', {
            cell_id: original,
            replay_code: 'await tools.read({path:"before.txt"}); for (;;) {}',
            yield_time_ms: 0,
          }),
          responseEnded('ToolUse'),
        ),
      ({ messages }) =>
        Stream.make(
          toolCall('wait', 'stop-replay', { cell_id: handle(messages), terminate: true }),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    const historical = testTool('read', {
      lockMode: 'shared',
      run: () => Effect.succeed('live data must not be read'),
    })

    const nestedTool = testTool('write-marker', {
      lockMode: 'exclusive',
      run: () => Effect.die('The interrupted tool was replayed.'),
    })

    const { beforeRecovery, events } = await withLoop(
      provider,
      [nestedTool, historical],
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore
        const beforeRecovery = yield* store.read(thread)

        yield* loop.run(thread)

        yield* loop.run(thread)

        return { beforeRecovery, events: yield* store.read(thread) }
      }),
      database,
    )

    return {
      beforeRecovery,
      events,
      provider,
      marker: await readFile(marker, 'utf8'),
      signal: child.signalCode,
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

describe('after a cell host crash', () => {
  let recovered: Awaited<ReturnType<typeof recoverCrashedCell>>

  beforeAll(async () => {
    recovered = await recoverCrashedCell()
  })

  test('retires a live cell and only its unfinished nested call after restart', () => {
    const { beforeRecovery, events, provider, marker, signal } = recovered
    const cellId = handle(provider.requestAt(0).messages)

    expect(signal).toBe('SIGKILL')
    expect(marker).toBe('x')
    expect(beforeRecovery.filter((event) => event._tag === 'CellEnded')).toEqual([])

    expect(
      events.filter(
        (event) =>
          (event._tag === 'CellStarted' || event._tag === 'CellEnded') && event.cellId === cellId,
      ),
    ).toMatchObject([
      { _tag: 'CellStarted', cellId },
      { _tag: 'CellEnded', cellId, status: 'InterruptedByRestart' },
    ])

    const completed = beforeRecovery.filter(
      (event) => event._tag === 'ToolCallFinished' && event.nested,
    )

    expect(completed).toMatchObject([
      {
        nested: { cellId, line: 2 },
        outcome: { _tag: 'Completed', content: 'recorded before crash' },
      },
    ])

    expect(events.filter((event) => event._tag === 'ToolCallFinished' && event.nested)).toEqual([
      ...completed,
      expect.objectContaining({
        nested: { cellId, line: 3 },
        outcome: { _tag: 'InterruptedByRestart' },
      }),
    ])

    expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
      _tag: 'ToolResult',
      toolCallId: 'collect',
      outcome: {
        _tag: 'Failed',
        message: expect.stringContaining(`Restart interrupted cell ${cellId}.`),
      },
    })
  })

  test('reconciles uncertain work and processes only the matching read receipt in a fresh cell', () => {
    const { events, provider } = recovered
    const cellId = handle(provider.requestAt(0).messages)

    const report = provider.requestAt(1).messages.at(-1)

    if (report?._tag !== 'ToolResult' || report.outcome._tag !== 'Failed') {
      throw new Error('Expected a restart report.')
    }

    expect(report.outcome.message).toContain('line 2 read: Completed (recorded read)')
    expect(report.outcome.message).toContain('line 3 write-marker: unknown after restart')
    expect(report.outcome.message).not.toContain('recorded before crash')
    expect(report.outcome.message).toContain('replay_code')

    expect(provider.requestAt(2).messages.slice(-6)).toMatchObject([
      {
        toolCallId: 'recover',
        outcome: {
          _tag: 'Completed',
          content: `Script completed. Historical reads from cell ${cellId}; no live tools ran.\n[["read"],"undefined","undefined","recorded before crash"]`,
        },
      },
      {
        toolCallId: 'different',
        outcome: { _tag: 'Failed', message: expect.stringContaining('does not match') },
      },
      {
        toolCallId: 'unused',
        outcome: {
          _tag: 'Failed',
          message: expect.stringContaining('Expected all recorded reads'),
        },
      },
      { toolCallId: 'forbidden', outcome: { _tag: 'Failed' } },
      {
        toolCallId: 'invalid',
        outcome: { _tag: 'Failed', message: expect.stringContaining('without terminate') },
      },
      {
        toolCallId: 'other',
        outcome: {
          _tag: 'Failed',
          message: expect.stringContaining('No eligible interrupted reads'),
        },
      },
    ])

    expect(
      events.filter((event) => event._tag === 'CellStarted' && event.replayOf === cellId),
    ).toHaveLength(5)

    expect(events.filter((event) => event._tag === 'ToolCallStarted' && event.nested)).toHaveLength(
      2,
    )
  })

  test('collects failed historical results and terminates a yielded replay by its own handle', () => {
    const { events, provider } = recovered
    const source = handle(provider.requestAt(0).messages)
    const replay = handle(provider.requestAt(3).messages)

    expect(replay).not.toBe(source)

    const started = events.find(
      (event) => event._tag === 'CellStarted' && event.toolCallId === 'different',
    )

    if (started?._tag !== 'CellStarted') {
      throw new Error('Missing failed historical cell.')
    }

    expect(started).toMatchObject({ replayOf: source })

    const result = (id: string) =>
      events.find((event) => event._tag === 'ToolCallFinished' && event.toolCallId === id)

    expect(result('different')).toMatchObject({
      outcome: { _tag: 'Failed' },
      cellDelivery: { cellId: started.cellId, status: 'Collected' },
    })

    expect(result('pause-replay')).toMatchObject({
      cellDelivery: { cellId: replay, status: 'Yielded' },
    })

    expect(
      events.find((event) => event._tag === 'CellEnded' && event.cellId === replay),
    ).toMatchObject({ status: 'Interrupted' })

    expect(result('stop-replay')).toMatchObject({
      outcome: { _tag: 'Completed', content: expect.stringContaining('no live tools ran.') },
      cellDelivery: { cellId: replay, status: 'Collected' },
    })
  })
})
