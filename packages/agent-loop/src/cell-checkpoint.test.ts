import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Layer, Stream } from 'effect'

import {
  exec,
  handle,
  loopLayer,
  signal,
  hold,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  stop,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { CodeModeCells } from './code-mode-cells.ts'
import { ThreadStore } from './thread-store.ts'

const source = `// @exec: {"durable":true}
const first = await tools.read({path:"a"});
const second = await tools.read({path:"b"});
text("prefix");
const value = [Date.now(), Math.random(), first + second];
text(value);
await suspend();
text("suffix");
[value,typeof store,typeof load,typeof tools.write]
`

test('releases a suspended worker and reconstructs one deterministic read prefix after reopening the database', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cell-checkpoint-'))

  const database = join(directory, 'history.sqlite')

  try {
    const waiting = Deferred.makeUnsafe<void>()

    const before = scriptedProvider([
      () => Stream.make(exec('start', source), responseEnded('ToolUse')),
      () => hold(waiting),
    ])

    let calls = 0

    const tools = [
      testTool('read', { lockMode: 'shared', run: () => Effect.sync(() => String(++calls)) }),
      testTool('write', { lockMode: 'exclusive', run: () => Effect.die('Unexpected write') }),
    ]

    const history = await runWithLoop(
      before.layer,
      tools,
      Effect.gen(function* () {
        const loop = yield* AgentLoop
        const store = yield* ThreadStore

        yield* loop.submit(thread, 'Read once.', 'Interrupt')

        yield* loop.run(thread).pipe(Effect.forkScoped)

        yield* Deferred.await(waiting)

        return yield* store.read(thread)
      }),
      database,
    )

    const end = history.find((event) => event._tag === 'CellEnded')
    const first = before.requestAt(1).messages.at(-1)

    expect(end).toMatchObject({
      status: 'Completed',
      workerShutdown: 'Closed',
      checkpoint: expect.stringMatching(/^[a-f0-9]{64}$/u),
    })

    if (
      first?._tag !== 'ToolResult' ||
      first.outcome._tag !== 'Completed' ||
      typeof first.outcome.content !== 'string' ||
      !end
    ) {
      throw new Error('Expected the suspension receipt.')
    }

    const [header, prefix, value] = first.outcome.content.split('\n')

    expect(header).toContain(
      `Script suspended. Resume with wait({cell_id:"${end.cellId}",resume:true})`,
    )

    expect(prefix).toBe('prefix')
    expect(value).toMatch(/^\[\d+,0\.\d+,"12"\]$/u)

    const after = scriptedProvider([
      () =>
        Stream.make(
          toolCall('wait', 'resume', { cell_id: end.cellId, resume: true }),
          responseEnded('ToolUse'),
        ),
      stop,
    ])

    const resumed = await runWithLoop(
      after.layer,
      tools,
      Effect.gen(function* () {
        const loop = yield* AgentLoop

        yield* loop.run(thread)

        return yield* (yield* ThreadStore).read(thread)
      }),
      database,
    )

    expect(calls).toBe(2)

    expect(resumed.filter((event) => event._tag === 'CellStarted')).toMatchObject([
      {},
      { replayOf: end.cellId },
    ])

    expect(after.requestAt(1).messages.at(-1)).toMatchObject({
      _tag: 'ToolResult',
      outcome: {
        _tag: 'Completed',
        content: `Script completed. Historical reads from cell ${end.cellId}; no live tools ran.\nsuffix\n[${value},"undefined","undefined","undefined"]`,
      },
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects divergence before exposing replayed output or entering the continuation', async () => {
  const result = await runWithLoop(
    scriptedProvider([]).layer,
    [],
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const owner = { threadId: thread, runId: RunId.make('run') }
      const tools = [{ name: 'read', help: '' }]
      const options = { yieldTimeMs: Infinity, yieldRequested: Effect.never }
      const script = 'text(await tools.read({id:7})); await suspend(); text("continued"); 17'
      const toolCallId = ToolCallId.make('capture')

      const id = yield* cells.start({
        ...owner,
        source: script,
        tools,
        toolCallId,
        durable: true,
        invoke: () => Effect.succeed({ _tag: 'Completed', content: 'recorded' }),
      })

      const original = yield* cells.observe(owner, id, options)

      if (original.state._tag !== 'Completed' || !original.state.checkpoint) {
        return yield* Effect.die('Expected a checkpoint.')
      }

      const checkpoint = original.state.checkpoint

      const resume = Effect.fnUntraced(function* (source: string, content: string, line: number) {
        const next = yield* cells.start({
          ...owner,
          source,
          tools,
          checkpoint,
          toolCallId: ToolCallId.make(crypto.randomUUID()),
          replay: {
            cellId: id,
            reads: [
              { name: 'read', args: { id: 7 }, line, outcome: { _tag: 'Completed', content } },
            ],
          },
        })

        const { state, output } = yield* cells.observe(owner, next, options)

        return { state, output }
      })

      return [
        yield* resume(script, 'different', 1),
        yield* resume(script + ';18', 'recorded', 1),
        yield* resume(script, 'recorded', 2),
      ]
    }).pipe(Effect.provide(CodeModeCells.layer)),
  )

  expect(result).toMatchObject([
    {
      state: { _tag: 'Failed', message: 'The durable script or its read history changed.' },
      output: '',
    },
    {
      state: { _tag: 'Failed', message: 'The durable script or its read history changed.' },
      output: '',
    },
    { state: { _tag: 'Failed', message: 'Read does not match the next receipt.' }, output: '' },
  ])
})

test('does not turn an ignored suspension followed by unrelated idle work into a checkpoint', async () => {
  const observed = await runWithLoop(
    scriptedProvider([]).layer,
    [],
    Effect.gen(function* () {
      const cells = yield* CodeModeCells
      const owner = { threadId: thread, runId: RunId.make('detached') }

      const id = yield* cells.start({
        ...owner,
        source: 'suspend(); await new Promise(() => {});',
        tools: [],
        toolCallId: ToolCallId.make('ignored'),
        durable: true,
        invoke: () => Effect.die('Unexpected call'),
      })

      return yield* cells.observe(owner, id, {
        yieldTimeMs: Infinity,
        yieldRequested: Effect.never,
      })
    }).pipe(Effect.provide(CodeModeCells.layer)),
  )

  expect(observed.state).toEqual({
    _tag: 'Failed',
    message: 'Expected one awaited suspend() in a durable script.',
  })
})

test('resumes a checkpoint committed after the model request opened without repeating the read', async () => {
  const release = Deferred.makeUnsafe<void>()
  const committed = Deferred.makeUnsafe<void>()

  const code =
    '// @exec: {"durable":true,"yield_time_ms":0}\nconst value=await tools.read({});await suspend();value'

  const provider = scriptedProvider([
    () => Stream.make(exec('begin', code), responseEnded('ToolUse')),
    ({ messages }) =>
      Stream.fromEffect(
        signal(release).pipe(
          Effect.andThen(Deferred.await(committed)),
          Effect.as(toolCall('wait', 'continue', { cell_id: handle(messages), resume: true })),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const store = Layer.effect(
    ThreadStore,
    Effect.map(ThreadStore, (store) => ({
      ...store,
      commitCell: (...args: Parameters<typeof store.commitCell>) =>
        store.commitCell(...args).pipe(Effect.tap(() => signal(committed))),
    })),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  let reads = 0

  const read = testTool('read', {
    lockMode: 'shared',
    run: () => Deferred.await(release).pipe(Effect.map(() => String(++reads))),
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'Read later.', 'Interrupt')

      yield* loop.run(thread)
    }).pipe(Effect.provide(loopLayer(provider.layer, [read], store)), Effect.timeout('30 seconds')),
  )

  const original = handle(provider.requestAt(1).messages)

  expect(reads).toBe(1)

  expect(provider.requestAt(2).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'continue',
    outcome: {
      _tag: 'Completed',
      content: `Script completed. Historical reads from cell ${original}; no live tools ran.\n1`,
    },
  })
})
