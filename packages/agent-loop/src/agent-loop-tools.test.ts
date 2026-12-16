import { expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Layer, Schema, Stream } from 'effect'

import {
  assistantText,
  exec,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  signal,
  stop,
  thread,
  testTool,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { cellCatalog } from './code-mode-declarations.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolOutputSpill } from './tool-output.ts'
import { defineTool, ToolFailure } from './tool-registry.ts'
import type { Tool, ToolLockMode } from './tool-registry.ts'

test('reserves room for a visible signature before indexing a shared result type', () => {
  const shape = { type: 'object', properties: { ['x'.repeat(2017)]: { type: 'string' } } }

  const { description } = cellCatalog(
    ['batch', 'scan', 'read'].map((name) => ({
      name,
      description: 'Look up records.',
      inputSchema: { type: 'string' },
      outputSchema: name === 'read' ? { type: 'string' } : shape,
    })),
  )

  expect(description).not.toContain('type Result')
  expect(description).toContain('tools.batch(...)')
  expect(description).toContain('tools.scan(...)')
  expect(description).toContain('tools.read(args: string): Promise<string>')
})

test('keeps field help inside referenced input objects and array items', () => {
  const entry = Schema.Struct({
    path: Schema.String.annotate({ description: 'Absolute only.' }),
  }).annotate({ identifier: 'LookupEntry' })

  const lookup = defineTool({
    name: 'lookup',
    description: 'Read a batch.',
    inputSchema: Schema.Struct({ entries: Schema.Array(entry) }).annotate({ identifier: 'Batch' }),
    outputSchema: Schema.String,
    lockMode: 'shared',
    run: () => Effect.succeed(''),
  })

  const { description, catalog } = cellCatalog([lookup.definition])

  expect(description).not.toContain('Absolute only.')
  expect(catalog[0]?.help).toContain('entries[].path: Absolute only.')
})

test('reports invalid arguments to the model without starting the tool', async () => {
  let invoked = false

  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'invalid', { code: 42 }),
        exec('lookup', 'await tools.lookup({ path: 42 })'),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [
      defineTool({
        name: 'lookup',
        description: 'Look up a file.',
        outputSchema: Schema.Json,
        inputSchema: Schema.Struct({ path: Schema.String }),
        lockMode: 'shared',
        run: ({ path }) => {
          invoked = true

          return Effect.succeed(path)
        },
      }),
    ],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'find a file', 'Interrupt')

      yield* loop.run(thread)

      return yield* store.read(thread)
    }),
  )

  expect(invoked).toBe(false)

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallStarted' && !event.nested ? [event.toolCallId] : [],
    ),
  ).toEqual([ToolCallId.make('lookup')])

  expect(events.filter((event) => event._tag === 'ToolCallFinished' && event.nested)).toMatchObject(
    [
      {
        nested: { line: 1 },
        outcome: {
          _tag: 'Failed',
          message: expect.stringMatching(/^Invalid arguments for lookup:.*path/s),
        },
      },
    ],
  )

  expect(
    provider.requestAt(1).messages.filter((message) => message._tag === 'ToolResult'),
  ).toMatchObject([
    {
      toolCallId: 'invalid',
      outcome: {
        _tag: 'Failed',
        message: expect.stringMatching(/^Invalid arguments for exec:.*code/s),
      },
    },
    {
      toolCallId: 'lookup',
      outcome: {
        _tag: 'Failed',
        message: expect.stringMatching(
          /^Script failed on line 1: Invalid arguments for lookup:.*path/s,
        ),
      },
    },
  ])
})

const dumpCode = '// @exec: {"max_output_tokens":30000}\ntext(await tools.dump({}))'

const dumpOutputs = async (
  parent: string,
  run: () => Effect.Effect<Schema.Json, ToolFailure>,
  code = dumpCode,
) => {
  const provider = scriptedProvider([
    () =>
      Stream.make(exec('first_dump', code), exec('second_dump', code), responseEnded('ToolUse')),
    stop,
  ])

  await runWithLoop(
    provider.layer,
    [testTool('dump', { lockMode: 'shared', run })],
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'dump the output', 'Interrupt')

      yield* loop.run(thread)
    }),
    undefined,
    undefined,
    ToolOutputSpill.layer(parent).pipe(Layer.provide(BunServices.layer)),
  )

  return provider.requestAt(1).messages.filter((message) => message._tag === 'ToolResult')
}

const spillPath = (result: Awaited<ReturnType<typeof dumpOutputs>>[number] | undefined) => {
  const content = result?.outcome._tag === 'Completed' ? result.outcome.content : null
  const preview = Schema.decodeUnknownSync(Schema.String)(content)
  const path = /\[Output truncated\. Full output: ([^\n]+)\]$/.exec(preview)?.[1]

  if (!path) {
    throw new Error('Expected a full output path.')
  }

  return { path, preview }
}

test('saves complete oversized outputs in one thread directory and gives the model bounded previews', async () => {
  const output = 'begin' + '📘'.repeat(20_000) + 'end'

  const parent = await mkdtemp(join(tmpdir(), 'harness-spill-test-'))

  try {
    const [first, second] = await dumpOutputs(parent, () => Effect.succeed(output))

    const { path, preview } = spillPath(first)
    const other = spillPath(second)

    expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(51_200)
    expect(preview).toMatch(/^Script completed\.\nbegin📘+…📘+end\n\[Output truncated/u)
    expect(dirname(path)).toBe(dirname(other.path))
    expect(basename(path)).toMatch(/^first_dump-/)
    expect(basename(other.path)).toMatch(/^second_dump-/)

    expect(await readFile(path, 'utf8')).toBe(`Script completed.\n${output}`)

    expect(await readFile(other.path, 'utf8')).toBe(`Script completed.\n${output}`)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('spills the unabridged observation even when its token budget is zero', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'harness-spill-test-'))

  try {
    const [first] = await dumpOutputs(
      parent,
      () => Effect.succeed('middle'),
      '// @exec: {"max_output_tokens":0}\ntext("head"); text(await tools.dump({})); "end"',
    )

    const { path, preview } = spillPath(first)

    expect(preview).toBe(`Script completed.\n[Output truncated. Full output: ${path}]`)

    expect(await readFile(path, 'utf8')).toBe('Script completed.\nhead\nmiddle\nend')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test.each([
  {
    name: 'a large print',
    code: 'text("first"); text("📘".repeat(300000)); text("later"); "last"',
    previewPattern: /^Script completed\.\nfirst\n📘+…📘+\nlater\nlast\n\[/u,
    filePattern:
      /^Script completed\.\nfirst\n📘+\n\[Cell output omitted at the retention limit\.\]\n📘+\nlater\nlast$/u,
  },
  {
    name: 'a large final value without prints',
    code: '"first" + "x".repeat(1048576) + "last"',
    previewPattern: /^Script completed\.\nfirstx+…x+last\n\[/,
    filePattern:
      /^Script completed\.\nfirstx+\n\[Cell output omitted at the retention limit\.\]\nx+last$/,
  },
])(
  'marks the retained file as incomplete after clipping $name',
  async ({ code, previewPattern, filePattern }) => {
    const parent = await mkdtemp(join(tmpdir(), 'harness-spill-test-'))

    try {
      const [first] = await dumpOutputs(parent, () => Effect.die('unexpected call'), code)

      const content = first?.outcome._tag === 'Completed' ? first.outcome.content : undefined
      const preview = Schema.decodeUnknownSync(Schema.String)(content)
      const path = /\[Output truncated\. Retained output: ([^\n]+)\]$/.exec(preview)?.[1]

      if (!path) {
        throw new Error('Expected a partial output file.')
      }

      expect(preview).toMatch(previewPattern)

      expect(await readFile(path, 'utf8')).toMatch(filePattern)
    } finally {
      await rm(parent, { recursive: true, force: true })
    }
  },
)

test('reports a successful preview when the full output cannot be saved', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'harness-spill-test-'))

  const blocked = join(parent, 'not-a-directory')
  const output = 'line\n'.repeat(20_000)

  try {
    await writeFile(blocked, 'do not overwrite')

    const [first] = await dumpOutputs(blocked, () => Effect.succeed(output))

    expect(first?.outcome).toMatchObject({
      _tag: 'Completed',
      content: expect.stringMatching(
        /^Script completed\.\nline\n[\s\S]+\[Output truncated\. Could not save the full output\.\]$/,
      ),
    })

    expect(await readFile(blocked, 'utf8')).toBe('do not overwrite')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('keeps an oversized tool failure failed when its spill cannot be saved', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'harness-failed-spill-test-'))

  const blocked = join(parent, 'not-a-directory')

  const code = [
    '// @exec: {"max_output_tokens":30000}',
    'await tools.dump({}).catch((error) => { text(error.message); throw error })',
  ].join('\n')

  try {
    await writeFile(blocked, 'unchanged')

    const [first] = await dumpOutputs(
      blocked,
      () => Effect.fail(new ToolFailure({ message: '📘'.repeat(20_000) })),
      code,
    )

    const outcome = first?.outcome

    if (outcome?._tag !== 'Failed') {
      throw new Error('Expected the tool result to remain failed.')
    }

    expect(outcome.message).toMatch(
      /^Script failed on line 2: 📘+…📘+\n\[Output truncated\. Could not save the full output\.\]$/u,
    )

    expect(Buffer.byteLength(outcome.message)).toBeLessThanOrEqual(51_200)

    expect(await readFile(blocked, 'utf8')).toBe('unchanged')
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

const responseEnds = (history: ReadonlyArray<ThreadEvent>) =>
  history.flatMap((event) => (event._tag === 'ResponseEnded' ? [event.responseId] : []))

test('starts a tool before its response ends', async () => {
  const storeForTool = Deferred.makeUnsafe<typeof ThreadStore.Service>()
  const commitsAtStart = Deferred.makeUnsafe<ReadonlyArray<string>>()
  const commitsAtContinuation = Deferred.makeUnsafe<ReadonlyArray<ThreadEvent>>()
  const started = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(exec('read', 'text(await tools.read({}))')).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.await(started).pipe(Effect.as(responseEnded('ToolUse')))),
        ),
      ),
    () =>
      Stream.fromEffect(
        Deferred.await(storeForTool).pipe(
          Effect.flatMap((store) => store.read(thread)),
          Effect.orDie,
          Effect.flatMap((events) => Deferred.succeed(commitsAtContinuation, events)),
          Effect.as(responseEnded()),
        ),
      ),
  ])

  const tools: Array<Tool> = [
    testTool('read', {
      lockMode: 'shared',
      run: () =>
        Effect.gen(function* () {
          const store = yield* Deferred.await(storeForTool)

          const events = yield* store.read(thread).pipe(Effect.orDie)

          yield* Deferred.succeed(
            commitsAtStart,
            events.map((event) => event._tag),
          )

          yield* signal(started)

          return 'contents'
        }),
    }),
  ]

  const { events, committed, continuation } = await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* Deferred.succeed(storeForTool, store)

      yield* loop.submit(thread, 'read this', 'Interrupt')

      yield* loop.run(thread)

      return {
        events: yield* store.read(thread),
        committed: yield* Deferred.await(commitsAtStart),
        continuation: yield* Deferred.await(commitsAtContinuation),
      }
    }),
  )

  expect(committed).toEqual([
    'InputQueued',
    'InputAccepted',
    'ItemCompleted',
    'ToolCallStarted',
    'CellStarted',
    'ToolCallStarted',
  ])

  expect(events.map((event) => event._tag).filter((tag) => tag !== 'ResponseEnded')).toEqual([
    'InputQueued',
    'InputAccepted',
    'ItemCompleted',
    'ToolCallStarted',
    'CellStarted',
    'ToolCallStarted',
    'ToolCallFinished',
    'CellEnded',
    'ToolCallFinished',
    'RunEnded',
  ])

  expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])

  expect(provider.requests).toHaveLength(2)
  expect(responseEnds(continuation)).toEqual([provider.requestAt(0).responseId])

  expect(responseEnds(events)).toEqual([
    provider.requestAt(0).responseId,
    provider.requestAt(1).responseId,
  ])

  expect(events.slice(-2).map((event) => event._tag)).toEqual(['ResponseEnded', 'RunEnded'])

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    toolCallId: 'read',
    outcome: { _tag: 'Completed', content: 'Script completed.\ncontents' },
  })
})

const nestedStarted = (events: ReadonlyArray<ThreadEvent>, name: string) =>
  events.some((event) => event._tag === 'ToolCallStarted' && event.nested?.name === name)

const awaitEvents = (
  store: typeof ThreadStore.Service,
  until: (events: ReadonlyArray<ThreadEvent>) => boolean,
) => Effect.yieldNow.pipe(Effect.andThen(store.read(thread)), Effect.repeat({ until }))

const cell = (name: string) => exec(name, `text(await tools.${name}({}))`)

test('runs parallel tools together and an exclusive tool alone', async () => {
  const readers = Deferred.makeUnsafe<void>()
  const exclusive = Deferred.makeUnsafe<void>()
  const exclusiveQueued = Deferred.makeUnsafe<void>()
  const exclusiveStarted = Deferred.makeUnsafe<void>()
  const lateQueued = Deferred.makeUnsafe<void>()
  const firstStarted = Deferred.makeUnsafe<void>()
  const secondStarted = Deferred.makeUnsafe<void>()
  const active = new Set<string>()
  const seen = new Map<string, Array<string>>()

  const tracked = (
    name: string,
    lockMode: ToolLockMode,
    started: Deferred.Deferred<void>,
    release: Effect.Effect<void>,
  ): Tool =>
    testTool(name, {
      lockMode,
      run: () =>
        Effect.gen(function* () {
          seen.set(name, [...active])

          active.add(name)

          yield* signal(started)

          yield* release

          active.delete(name)

          return name
        }),
    })

  const provider = scriptedProvider([
    () =>
      Stream.make(cell('first'), cell('second')).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.all([Deferred.await(firstStarted), Deferred.await(secondStarted)]).pipe(
              Effect.as(cell('exclusive')),
            ),
          ),
        ),
        Stream.concat(
          Stream.fromEffect(
            signal(exclusiveQueued).pipe(
              Effect.andThen(Deferred.await(exclusiveStarted)),
              Effect.as(cell('late')),
            ),
          ),
        ),
        Stream.concat(
          Stream.fromEffect(signal(lateQueued).pipe(Effect.as(responseEnded('ToolUse')))),
        ),
      ),
    stop,
  ])

  const tools = [
    tracked('first', 'shared', firstStarted, Deferred.await(readers)),
    tracked('second', 'shared', secondStarted, Deferred.await(readers)),
    tracked('exclusive', 'exclusive', exclusiveStarted, Deferred.await(exclusive)),
    tracked('late', 'shared', Deferred.makeUnsafe(), Effect.void),
  ]

  await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'run the tools', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(exclusiveQueued)

      yield* awaitEvents(store, (events) => nestedStarted(events, 'exclusive'))

      yield* signal(readers)

      yield* Deferred.await(lateQueued)

      yield* awaitEvents(store, (events) => nestedStarted(events, 'late'))

      yield* signal(exclusive)

      yield* Fiber.join(running)
    }),
  )

  const overlaps = [...seen].flatMap(([name, peers]) =>
    peers.map((peer) => [name, peer].toSorted().join(' + ')),
  )

  expect([...seen.keys()].toSorted()).toEqual(['exclusive', 'first', 'late', 'second'])
  expect(overlaps).toEqual(['first + second'])
})

test('completes sibling tool calls after a tool defects', async () => {
  const siblingStarted = Deferred.makeUnsafe<void>()
  const siblingRelease = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(
        exec('defective', 'text(await tools.defective({}))'),
        exec('sibling', 'text(await tools.sibling({}))'),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  const tools: Array<Tool> = [
    testTool('defective', {
      lockMode: 'shared',
      run: () =>
        Deferred.await(siblingStarted).pipe(Effect.andThen(Effect.die(new Error('Tool defect')))),
    }),
    testTool('sibling', {
      lockMode: 'shared',
      run: () =>
        signal(siblingStarted).pipe(
          Effect.andThen(Deferred.await(siblingRelease)),
          Effect.as('sibling result'),
        ),
    }),
  ]

  const events = await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'run both tools', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* awaitEvents(store, (events) =>
        events.some(
          (event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'defective',
        ),
      )

      yield* signal(siblingRelease)

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }),
  )

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallFinished' && event.nested ? [event.outcome] : [],
    ),
  ).toEqual([
    { _tag: 'Failed', message: 'Tool execution failed' },
    { _tag: 'Completed', content: 'sibling result' },
  ])

  expect(
    provider.requestAt(1).messages.filter((message) => message._tag === 'ToolResult'),
  ).toMatchObject([
    {
      toolCallId: 'defective',
      outcome: { _tag: 'Failed', message: 'Script failed on line 1: Tool execution failed' },
    },
    {
      toolCallId: 'sibling',
      outcome: { _tag: 'Completed', content: 'Script completed.\nsibling result' },
    },
  ])
})

test('delivers tool results in call order after reverse completion', async () => {
  const firstStarted = Deferred.makeUnsafe<void>()
  const firstRelease = Deferred.makeUnsafe<void>()
  const secondReturned = Deferred.makeUnsafe<void>()
  const firstCode = 'text(await tools.first({}))'
  const secondCode = 'text(await tools.second({}))'

  const provider = scriptedProvider([
    () =>
      Stream.make(assistantText('reading'), exec('first', firstCode)).pipe(
        Stream.concat(
          Stream.fromEffect(
            Deferred.await(firstStarted).pipe(Effect.as(exec('second', secondCode))),
          ),
        ),
        Stream.concat(Stream.make(responseEnded('ToolUse'))),
      ),
    stop,
  ])

  const tools: Array<Tool> = [
    testTool('first', {
      lockMode: 'shared',
      run: () =>
        signal(firstStarted).pipe(Effect.andThen(Deferred.await(firstRelease)), Effect.as('one')),
    }),
    testTool('second', {
      lockMode: 'shared',
      run: () => signal(secondReturned).pipe(Effect.as('two')),
    }),
  ]

  const events = await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'read both', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(secondReturned)

      yield* awaitEvents(store, (events) =>
        events.some((event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'second'),
      )

      yield* signal(firstRelease)

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }),
  )

  const messages = provider.requestAt(1).messages

  const finished = events.flatMap((event) =>
    event._tag === 'ToolCallFinished' && !event.nested ? [String(event.toolCallId)] : [],
  )

  expect(finished).toEqual(['second', 'first'])

  expect(messages.map((message) => message._tag)).toEqual([
    'UserMessage',
    'ModelResponse',
    'ToolResult',
    'ToolResult',
  ])

  expect(messages.find((message) => message._tag === 'ModelResponse')?.items).toEqual([
    { _tag: 'AssistantText', text: 'reading' },
    {
      _tag: 'ToolCall',
      toolCallId: ToolCallId.make('first'),
      name: 'exec',
      arguments: { code: firstCode },
    },
    {
      _tag: 'ToolCall',
      toolCallId: ToolCallId.make('second'),
      name: 'exec',
      arguments: { code: secondCode },
    },
  ])

  expect(messages.filter((message) => message._tag === 'ToolResult')).toEqual([
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('first'),
      outcome: { _tag: 'Completed', content: 'Script completed.\none' },
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('second'),
      outcome: { _tag: 'Completed', content: 'Script completed.\ntwo' },
    },
  ])
})
