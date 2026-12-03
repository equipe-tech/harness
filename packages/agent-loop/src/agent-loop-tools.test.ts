import { expect, test } from 'bun:test'
import { readFile, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Schema, Stream } from 'effect'

import {
  assistantText,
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
import { ThreadStore } from './thread-store.ts'
import { defineTool } from './tool-registry.ts'
import type { Tool } from './tool-registry.ts'

test('reports invalid arguments to the model without starting the tool', async () => {
  let invoked = false

  const provider = scriptedProvider([
    () => Stream.make(toolCall('lookup', 'lookup', { path: 42 }), responseEnded('ToolUse')),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [
      defineTool({
        name: 'lookup',
        description: 'Look up a file.',
        inputSchema: Schema.Struct({ path: Schema.String }),
        parallel: true,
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
  expect(events.some((event) => event._tag === 'ToolCallStarted')).toBe(false)

  expect(provider.requestAt(1).messages.find(({ _tag }) => _tag === 'ToolResult')).toMatchObject({
    outcome: {
      _tag: 'Failed',
      message: expect.stringMatching(/Invalid arguments for lookup:.*path/s),
    },
  })
})

test('saves the complete oversized output and gives the model a bounded preview', async () => {
  const output = '📘'.repeat(20_000)

  const provider = scriptedProvider([
    () => Stream.make(toolCall('dump'), responseEnded('ToolUse')),
    stop,
  ])

  await runWithLoop(
    provider.layer,
    [testTool('dump', { parallel: true, run: () => Effect.succeed(output) })],
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'dump the output', 'Interrupt')

      yield* loop.run(thread)
    }),
  )

  const result = provider.requestAt(1).messages.find((message) => message._tag === 'ToolResult')
  const content = result?.outcome._tag === 'Completed' ? result.outcome.content : null
  const preview = Schema.decodeUnknownSync(Schema.String)(content)
  const path = /\[Output truncated\. Full output: ([^\n]+)\]$/.exec(preview)?.[1]

  if (!path) {
    throw new Error('Expected a full output path.')
  }

  try {
    expect(Buffer.byteLength(preview)).toBeLessThanOrEqual(51_200)
    expect(preview).toMatch(/^📘+\n\[Output truncated/u)

    expect(await readFile(path, 'utf8')).toBe(output)
  } finally {
    await rm(dirname(path), { recursive: true, force: true })
  }
})

test('starts a tool before its response ends', async () => {
  const storeForTool = Deferred.makeUnsafe<typeof ThreadStore.Service>()
  const commitsAtStart = Deferred.makeUnsafe<ReadonlyArray<string>>()
  const started = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(toolCall('read')).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.await(started).pipe(Effect.as(responseEnded('ToolUse')))),
        ),
      ),
    stop,
  ])

  const tools: Array<Tool> = [
    testTool('read', {
      parallel: true,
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

  const { events, committed } = await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* Deferred.succeed(storeForTool, store)

      yield* loop.submit(thread, 'read this', 'Interrupt')

      yield* loop.run(thread)

      return { events: yield* store.read(thread), committed: yield* Deferred.await(commitsAtStart) }
    }),
  )

  expect(committed).toEqual(['InputQueued', 'InputAccepted', 'ItemCompleted', 'ToolCallStarted'])

  expect(events.map((event) => [event.sequence, event._tag])).toEqual([
    [1, 'InputQueued'],
    [2, 'InputAccepted'],
    [3, 'ItemCompleted'],
    [4, 'ToolCallStarted'],
    [5, 'ToolCallFinished'],
    [6, 'RunEnded'],
  ])

  expect(provider.requests).toHaveLength(2)
})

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
    parallel: boolean,
    started: Deferred.Deferred<void>,
    release: Effect.Effect<void>,
  ): Tool =>
    testTool(name, {
      parallel,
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
      Stream.make(toolCall('first'), toolCall('second')).pipe(
        Stream.concat(
          Stream.fromEffect(
            Effect.all([Deferred.await(firstStarted), Deferred.await(secondStarted)]).pipe(
              Effect.as(toolCall('exclusive')),
            ),
          ),
        ),
        Stream.concat(
          Stream.fromEffect(
            signal(exclusiveQueued).pipe(
              Effect.andThen(Deferred.await(exclusiveStarted)),
              Effect.as(toolCall('late')),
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
    tracked('first', true, firstStarted, Deferred.await(readers)),
    tracked('second', true, secondStarted, Deferred.await(readers)),
    tracked('exclusive', false, exclusiveStarted, Deferred.await(exclusive)),
    tracked('late', true, Deferred.makeUnsafe(), Effect.void),
  ]

  await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'run the tools', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(exclusiveQueued)

      yield* signal(readers)

      yield* Deferred.await(lateQueued)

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
    () => Stream.make(toolCall('defective'), toolCall('sibling'), responseEnded('ToolUse')),
    stop,
  ])

  const tools: Array<Tool> = [
    testTool('defective', {
      parallel: true,
      run: () =>
        Deferred.await(siblingStarted).pipe(Effect.andThen(Effect.die(new Error('Tool defect')))),
    }),
    testTool('sibling', {
      parallel: true,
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

      yield* Effect.yieldNow.pipe(
        Effect.andThen(store.read(thread)),
        Effect.repeat({
          until: (events) =>
            events.some(
              (event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'defective',
            ),
        }),
      )

      yield* signal(siblingRelease)

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }),
  )

  expect(events.filter((event) => event._tag === 'ToolCallFinished')).toMatchObject([
    { toolCallId: 'defective', outcome: { _tag: 'Failed' } },
    { toolCallId: 'sibling', outcome: { _tag: 'Completed', content: 'sibling result' } },
  ])

  expect(
    provider.requestAt(1).messages.filter((message) => message._tag === 'ToolResult'),
  ).toMatchObject([
    { toolCallId: 'defective', outcome: { _tag: 'Failed' } },
    { toolCallId: 'sibling', outcome: { _tag: 'Completed', content: 'sibling result' } },
  ])
})

test('delivers tool results in call order after reverse completion', async () => {
  const firstStarted = Deferred.makeUnsafe<void>()
  const firstRelease = Deferred.makeUnsafe<void>()
  const secondReturned = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.make(assistantText('reading'), toolCall('first')).pipe(
        Stream.concat(
          Stream.fromEffect(Deferred.await(firstStarted).pipe(Effect.as(toolCall('second')))),
        ),
        Stream.concat(Stream.make(responseEnded('ToolUse'))),
      ),
    stop,
  ])

  const tools: Array<Tool> = [
    testTool('first', {
      parallel: true,
      run: () =>
        signal(firstStarted).pipe(Effect.andThen(Deferred.await(firstRelease)), Effect.as('one')),
    }),
    testTool('second', {
      parallel: true,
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

      yield* Effect.yieldNow.pipe(
        Effect.andThen(store.read(thread)),
        Effect.repeat({
          until: (events) =>
            events.some(
              (event) => event._tag === 'ToolCallFinished' && event.toolCallId === 'second',
            ),
        }),
      )

      yield* signal(firstRelease)

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }),
  )

  const messages = provider.requestAt(1).messages
  const finished = events.filter((event) => event._tag === 'ToolCallFinished')

  expect(finished.map((event) => String(event.toolCallId))).toEqual(['second', 'first'])

  expect(messages?.map((message) => message._tag)).toEqual([
    'UserMessage',
    'ModelResponse',
    'ToolResult',
    'ToolResult',
  ])

  expect(messages?.find((message) => message._tag === 'ModelResponse')?.items).toEqual([
    { _tag: 'AssistantText', text: 'reading' },
    { _tag: 'ToolCall', toolCallId: ToolCallId.make('first'), name: 'first', arguments: {} },
    { _tag: 'ToolCall', toolCallId: ToolCallId.make('second'), name: 'second', arguments: {} },
  ])

  expect(messages?.filter((message) => message._tag === 'ToolResult')).toEqual([
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('first'),
      outcome: { _tag: 'Completed', content: 'one' },
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('second'),
      outcome: { _tag: 'Completed', content: 'two' },
    },
  ])
})
