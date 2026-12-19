import { expect, test } from 'bun:test'

import { InputId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'

import {
  assistantText,
  exec,
  handle,
  hold,
  loopLayer,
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
import { codeModeCatalog } from './code-mode-tools.ts'
import { ModelProvider, ProviderError } from './model-provider.ts'
import type { ProviderEvent } from './model-provider.ts'
import { ThreadStore } from './thread-store.ts'
import type { Tool } from './tool-registry.ts'

test('estimates and sends one built-in ask even when the work registry declares that name', async () => {
  const provider = scriptedProvider([stop])

  const tools = ['read', 'ask'].map((name) =>
    testTool(name, { lockMode: 'none', run: () => Effect.succeed(null) }),
  )

  await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'read this', 'Interrupt')

      yield* loop.run(thread)
    }),
  )

  const request = provider.requestAt(0)
  const estimation = codeModeCatalog(tools.map(({ definition }) => definition)).worker

  expect(request.tools.map(({ name }) => name)).toEqual(['exec', 'wait', 'ask'])
  expect(estimation).toEqual(request.tools)
  expect(estimation[0]?.description).not.toContain('tools.ask(')
})

test('discovers namespaced tools without executing them or exposing direct controls', async () => {
  const names = ['mcp__forge__issues', 'mcp__forge__labels', 'track.issues', 'ask', 'constructor']

  const tools = names.map((key) =>
    testTool(key, { lockMode: 'none', run: () => Effect.die('Discovery must not dispatch') }),
  )

  const provider = scriptedProvider([
    () =>
      Stream.make(
        exec(
          'find',
          `
          const search = options => api(options).map(hit => hit.name);
          [
            search({query:"ISSUES", namespace:"forge"}),
            search({query:"issues track", limit:1}),
            search({namespace:"track"}),
            search({query:"forge",limit:1}),
            search({query:"ask"}),
            api("constructor").includes("tools.constructor("),
            [{}, {query:"issues",limit:0}, {query:"x",namespace:1}].every(o => {
              try { api(o); return false } catch { return true }
            })
          ]
        `,
        ),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'Find issues.', 'Interrupt')

      yield* loop.run(thread)
    }),
  )

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    outcome: {
      _tag: 'Completed',
      content:
        'Script completed.\n[["mcp__forge__issues"],["track.issues"],["track.issues"],["mcp__forge__issues"],[],true,true]',
    },
  })
})

test('bounds the UTF-8 index without removing omitted tools from discovery or execution', async () => {
  const name = '📘'.repeat(325)

  const tools = [name, 'read'].map((key) =>
    testTool(key, { lockMode: 'none', run: () => Effect.succeed(key === name ? 17 : 42) }),
  )

  const provider = scriptedProvider([
    () =>
      Stream.make(
        exec(
          'lookup',
          'const name = "📘".repeat(325); [api().includes(name), api(name).includes(name), await tools[name]({})]',
        ),
        responseEnded('ToolUse'),
      ),
    stop,
  ])

  await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'Run the book tool.', 'Interrupt')

      yield* loop.run(thread)
    }),
  )

  const description = provider.requestAt(0).tools[0]?.description ?? ''

  expect(Buffer.byteLength(description)).toBeLessThanOrEqual(2500)
  expect(description).not.toContain('📘')
  expect(description).toContain('tools.read(')

  expect(provider.requestAt(1).messages.at(-1)).toMatchObject({
    _tag: 'ToolResult',
    outcome: { _tag: 'Completed', content: 'Script completed.\n[true,true,17]' },
  })
})

test('interrupts a response without discarding closed items or stopping started tools', async () => {
  const started = Deferred.makeUnsafe<void>()
  const continued = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()
  const waiting = Deferred.makeUnsafe<void>()
  const stopped = Deferred.makeUnsafe<void>()
  const openDraft: ProviderEvent = { _tag: 'TextDelta', text: 'unfinished draft' }
  const code = 'text(await tools.read({}))'

  const reasoning: ProviderEvent = {
    _tag: 'ItemClosed',
    item: { _tag: 'Reasoning', text: 'thought', signature: { model: 'stub', value: 'signature' } },
  }

  const provider = scriptedProvider([
    () =>
      Stream.make(
        reasoning,
        assistantText('saved text'),
        toolCall('exec', 'cell', { code }),
        openDraft,
      ).pipe(Stream.concat(hold(waiting)), Stream.ensuring(signal(stopped))),
    ({ messages }) =>
      Stream.fromEffect(
        signal(continued).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(toolCall('wait', 'collect', { cell_id: handle(messages) })),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded('ToolUse')))),
    stop,
  ])

  const tools: Array<Tool> = [
    testTool('read', {
      lockMode: 'shared',
      run: () =>
        signal(started).pipe(Effect.andThen(Deferred.await(release)), Effect.as('contents')),
    }),
  ]

  const { queued, beforeRelease, events, published } = await runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'read this', 'Interrupt')

      const deltas = yield* loop.deltas.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      )

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      yield* Deferred.await(waiting)

      const queued = yield* loop.submit(thread, 'read that instead', 'Interrupt')

      yield* Deferred.await(stopped)

      yield* Deferred.await(continued)

      const beforeRelease = yield* store.read(thread)

      yield* signal(release)

      yield* Fiber.join(running)

      return {
        queued,
        beforeRelease,
        events: yield* store.read(thread),
        published: yield* Fiber.join(deltas),
      }
    }),
  )

  const initial = provider.requestAt(0)
  const next = provider.requestAt(1)
  const cellId = handle(next.messages)

  expect(initial).toMatchObject({
    model: 'stub',
    thinking: 'low',
    speed: 'fast',
    systemPrompt: 'Fixture prompt',
    tools: [{ name: 'exec' }, { name: 'wait' }, { name: 'ask' }],
  })

  expect(initial.tools[0]?.description).toContain(
    'tools.read(args: Record<string, unknown>): Promise<unknown>',
  )

  expect(initial.tools.map((tool) => Object.keys(tool).sort())).toEqual([
    ['description', 'format', 'inputSchema', 'name'],
    ['description', 'inputSchema', 'name'],
    ['description', 'inputSchema', 'name'],
  ])

  expect(published).toEqual([
    {
      threadId: thread,
      runId: initial.runId,
      responseId: initial.responseId,
      text: 'unfinished draft',
    },
  ])

  expect(
    beforeRelease.find((event) => event._tag === 'InputQueued' && event.inputId === queued),
  ).toMatchObject({
    delivery: 'Interrupt',
    text: 'read that instead',
  })

  expect(
    beforeRelease.find((event) => event._tag === 'InputAccepted' && event.inputId === queued),
  ).toMatchObject({ runId: initial.runId })

  expect(
    beforeRelease.filter((event) => event._tag === 'ToolCallStarted' && event.nested),
  ).toMatchObject([{ nested: { cellId, line: 1, name: 'read', arguments: {} } }])

  expect(
    beforeRelease.filter((event) => event._tag === 'ToolCallFinished' && event.nested),
  ).toEqual([])

  expect(JSON.stringify(events)).not.toContain('unfinished draft')

  expect(
    events
      .filter((event) => event._tag === 'ItemCompleted')
      .filter(({ responseId }) => responseId === initial.responseId)
      .map(({ item }) => item),
  ).toEqual([
    { _tag: 'Reasoning', text: 'thought', signature: { model: 'stub', value: 'signature' } },
    { _tag: 'AssistantText', text: 'saved text' },
    { _tag: 'ToolCall', toolCallId: ToolCallId.make('cell'), name: 'exec', arguments: { code } },
  ])

  expect(events.filter((event) => event._tag === 'ToolCallFinished' && event.nested)).toMatchObject(
    [{ nested: { cellId, line: 1 }, outcome: { _tag: 'Completed', content: 'contents' } }],
  )

  expect(next.messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'read this' },
    {
      _tag: 'ModelResponse',
      responseId: initial.responseId,
      items: [
        { _tag: 'Reasoning', text: 'thought', signature: { model: 'stub', value: 'signature' } },
        { _tag: 'AssistantText', text: 'saved text' },
        {
          _tag: 'ToolCall',
          toolCallId: ToolCallId.make('cell'),
          name: 'exec',
          arguments: { code },
        },
      ],
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('cell'),
      outcome: { _tag: 'Completed', content: `Script running with cell ID ${cellId}` },
    },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'read that instead' },
  ])

  expect(provider.requestAt(2).messages.at(-1)).toEqual({
    _tag: 'ToolResult',
    toolCallId: ToolCallId.make('collect'),
    outcome: { _tag: 'Completed', content: 'Script completed.\ncontents' },
  })
})

test('commits the usage of each ended response with its model and prompt size', async () => {
  const usage = { input: 120, output: 30, cacheRead: 900, cacheWrite: 40 }

  const provider = scriptedProvider([
    () =>
      Stream.make(assistantText('done'), {
        _tag: 'ResponseEnded',
        stopReason: 'Stop',
        unfinished: false,
        usage,
      }),
  ])

  const events = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'answer', 'Interrupt')

      yield* loop.run(thread)

      return yield* store.read(thread)
    }),
  )

  const request = provider.requestAt(0)

  expect(events.filter((event) => event._tag === 'ResponseEnded')).toEqual([
    {
      _tag: 'ResponseEnded',
      sequence: 4,
      recordedAt: expect.any(Number),
      runId: request.runId,
      responseId: request.responseId,
      decision: 'End',
      model: 'stub',
      usage,
      promptCharacters: 2783,
    },
  ])
})

test('ends a billing-restricted run and waits for new input before calling the model', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.fail(
        new ProviderError({ reason: 'BillingRestricted', message: 'Usage credits denied' }),
      ),
    stop,
  ])

  const { failure, retry, events } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'first input', 'Interrupt')

      const failure = yield* loop.run(thread).pipe(Effect.flip)
      const retry = yield* loop.run(thread).pipe(Effect.result)

      yield* loop.submit(thread, 'new input', 'Interrupt')

      yield* loop.run(thread)

      return { failure, retry, events: yield* store.read(thread) }
    }),
  )

  expect(failure).toMatchObject({ _tag: 'ProviderError', reason: 'BillingRestricted' })
  expect(retry._tag).toBe('Success')
  expect(provider.requests).toHaveLength(2)

  expect(provider.requestAt(1).messages.at(-1)).toEqual({
    _tag: 'UserMessage',
    attachments: [],
    mentions: [],
    text: 'new input',
  })

  expect(provider.requestAt(1).runId).not.toBe(provider.requestAt(0).runId)

  expect(events).toContainEqual(
    expect.objectContaining({ _tag: 'RunEnded', runId: provider.requestAt(0).runId }),
  )

  expect(events.some((event) => event._tag === 'RunPaused')).toBe(false)
})

test('a late cancellation leaves the saved terminal failure intact', async () => {
  const ended = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.fail(
        new ProviderError({ reason: 'BillingRestricted', message: 'Usage credits denied' }),
      ),
  ])

  const gatedStore = Layer.effect(
    ThreadStore,
    ThreadStore.use((store) =>
      Effect.succeed(
        ThreadStore.of({
          ...store,
          appendBatch: (id, events) =>
            store
              .appendBatch(id, events)
              .pipe(
                Effect.tap(() =>
                  events.some(({ _tag }) => _tag === 'RunEnded')
                    ? signal(ended).pipe(Effect.andThen(Deferred.await(release)))
                    : Effect.void,
                ),
              ),
        }),
      ),
    ),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  const { failure, events } = await Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* loop.submit(thread, 'start a run', 'Interrupt')

    const running = yield* loop.run(thread).pipe(Effect.flip, Effect.forkScoped)

    yield* Deferred.await(ended)

    const runId = provider.requestAt(0).runId

    const cancelling = yield* loop
      .cancel(thread, runId)
      .pipe(Effect.forkScoped({ startImmediately: true }))

    yield* signal(release)

    yield* Fiber.join(cancelling)

    return { failure: yield* Fiber.join(running), events: yield* store.read(thread) }
  }).pipe(
    Effect.scoped,
    Effect.provide(loopLayer(provider.layer, [], gatedStore)),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(failure).toMatchObject({ _tag: 'ProviderError', reason: 'BillingRestricted' })

  expect(events.at(-1)).toMatchObject({
    _tag: 'RunEnded',
    runId: provider.requestAt(0).runId,
    failure: { reason: 'BillingRestricted', message: 'Usage credits denied' },
  })
})

test('holds follow-up input until the previous run ends', async () => {
  const waiting = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () =>
      Stream.fromEffect(
        signal(waiting).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(assistantText('first response')),
        ),
      ).pipe(Stream.concat(Stream.make(responseEnded('Stop', true)))),
    stop,
    stop,
  ])

  const { followUp, events } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'first input', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(waiting)

      const followUp = yield* loop.submit(thread, 'later input', 'FollowUp')

      yield* signal(release)

      yield* Fiber.join(running)

      return { followUp, events: yield* store.read(thread) }
    }),
  )

  const initial = provider.requestAt(0)
  const continuation = provider.requestAt(1)
  const next = provider.requestAt(2)

  expect(continuation.runId).toBe(initial.runId)

  expect(continuation.messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'first input' },
    {
      _tag: 'ModelResponse',
      responseId: initial.responseId,
      items: [{ _tag: 'AssistantText', text: 'first response' }],
    },
  ])

  expect(next.runId).not.toBe(initial.runId)

  expect(next.messages.at(-1)).toEqual({
    _tag: 'UserMessage',
    attachments: [],
    mentions: [],
    text: 'later input',
  })

  expect(
    events.filter((event) => event._tag === 'RunEnded' || event._tag === 'InputAccepted'),
  ).toMatchObject([
    { _tag: 'InputAccepted', runId: initial.runId },
    { _tag: 'RunEnded', runId: initial.runId },
    { _tag: 'InputAccepted', inputId: followUp, runId: next.runId },
    { _tag: 'RunEnded', runId: next.runId },
  ])
})

test('records cancellation once and tells the next model request', async () => {
  const started = Deferred.makeUnsafe<void>()
  const interrupted = Deferred.makeUnsafe<void>()
  const waiting = Deferred.makeUnsafe<void>()

  const code = 'await tools.block({})'

  const provider = scriptedProvider([
    () => Stream.make(toolCall('exec', 'cell', { code })).pipe(Stream.concat(hold(waiting))),
    stop,
  ])

  const released: Array<{ readonly threadId: string; readonly model: string }> = []

  const observed = Layer.effect(
    ModelProvider,
    Effect.map(ModelProvider, (service) => ({
      ...service,
      discardToolExchange: (target) => Effect.sync(() => released.push(target)).pipe(Effect.asVoid),
    })),
  ).pipe(Layer.provide(provider.layer))

  const tools: Array<Tool> = [
    testTool('block', {
      lockMode: 'exclusive',
      run: () =>
        signal(started).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => signal(interrupted)),
        ),
    }),
  ]

  const { events, toolInterrupted } = await runWithLoop(
    observed,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'wait for this', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      yield* Deferred.await(waiting)

      yield* loop.cancel(thread)

      yield* Fiber.join(running)

      const events = yield* store.read(thread)
      const toolInterrupted = yield* Deferred.isDone(interrupted)

      expect(released).toEqual([{ threadId: 'thread', model: 'stub' }])

      yield* loop.submit(thread, 'what happened?', 'FollowUp')

      yield* loop.run(thread)

      return { events, toolInterrupted }
    }),
  )

  expect(toolInterrupted).toBe(true)

  const runId = provider.requestAt(0).runId
  const cellId = handle(provider.requestAt(1).messages.slice(0, 3))

  expect(events.filter((event) => event._tag === 'RunCancelled')).toHaveLength(1)

  expect(events.slice(-4)).toMatchObject([
    { _tag: 'RunCancelled', runId },
    {
      _tag: 'ToolCallFinished',
      toolCallId: 'cell',
      outcome: { _tag: 'Completed', content: `Script running with cell ID ${cellId}` },
    },
    {
      _tag: 'ToolCallFinished',
      nested: { cellId, line: 1 },
      outcome: { _tag: 'Cancelled' },
    },
    { _tag: 'CellEnded', runId, cellId, status: 'Interrupted' },
  ])

  expect(
    events.filter((event) => event._tag === 'ItemCompleted').map((event) => event.item._tag),
  ).toEqual(['ToolCall'])

  expect(provider.requestAt(1).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'wait for this' },
    {
      _tag: 'ModelResponse',
      responseId: provider.requestAt(0).responseId,
      items: [
        {
          _tag: 'ToolCall',
          toolCallId: ToolCallId.make('cell'),
          name: 'exec',
          arguments: { code },
        },
      ],
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('cell'),
      outcome: { _tag: 'Completed', content: `Script running with cell ID ${cellId}` },
    },
    {
      _tag: 'RunNote',
      text: 'The user cancelled the run. Tools may have partly run, and command sessions may still be running.',
    },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'what happened?' },
  ])
})

test('cancels a run left open by a provider failure', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.fail(
        new ProviderError({ reason: 'ProviderUnavailable', message: 'Fixture stream failed.' }),
      ),
    stop,
  ])

  const { failure, beforeCancel, events } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'start a run', 'Interrupt')

      const failure = yield* loop.run(thread).pipe(Effect.flip)
      const beforeCancel = yield* store.read(thread)

      yield* loop.cancel(thread)

      yield* loop.run(thread)

      return { failure, beforeCancel, events: yield* store.read(thread) }
    }),
  )

  const { runId } = provider.requestAt(0)

  expect(failure).toMatchObject({ _tag: 'ProviderError', reason: 'ProviderUnavailable' })

  expect(beforeCancel.map((event) => event._tag)).toEqual([
    'InputQueued',
    'InputAccepted',
    'RunPaused',
  ])

  expect(events).toMatchObject([...beforeCancel, { _tag: 'RunCancelled', runId }])
  expect(provider.requests).toHaveLength(1)
})

test('continues a cancelled thread in a new run that carries a note instead of a message', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.fail(
        new ProviderError({ reason: 'ProviderUnavailable', message: 'Fixture stream failed.' }),
      ),
    stop,
  ])

  const continuation = InputId.make('continue-1')

  const { repeated, events } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'start a run', 'Interrupt')

      yield* loop.run(thread).pipe(Effect.flip)

      yield* loop.cancel(thread)

      yield* loop.requestContinuation(thread, continuation)

      const repeated = yield* loop.requestContinuation(thread, continuation)

      yield* loop.run(thread)

      return { repeated, events: yield* store.read(thread) }
    }),
  )

  expect(repeated).toBe(continuation)
  expect(provider.requests).toHaveLength(2)
  expect(provider.requestAt(1).runId).not.toBe(provider.requestAt(0).runId)

  expect(provider.requestAt(1).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'start a run' },
    {
      _tag: 'RunNote',
      text: 'The user cancelled the run. Tools may have partly run, and command sessions may still be running.',
    },
    {
      _tag: 'RunNote',
      text: 'The user asked you to continue. Pick up the work where the last run stopped.',
    },
  ])

  expect(
    events.filter((event) => event._tag === 'InputQueued' && event.continuation === true),
  ).toHaveLength(1)
})

test('ends a truncated response as a failure and keeps its partial answer for explicit continuation', async () => {
  const usage = { input: 12, output: 1024, cacheRead: 0, cacheWrite: 0 }

  const provider = scriptedProvider([
    () => Stream.make(assistantText('partial'), { ...responseEnded('Length'), usage }),
    stop,
  ])

  const { result, failed, events } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'answer', 'Interrupt')

      const result = yield* Effect.result(loop.run(thread))
      const failed = yield* store.read(thread)

      yield* loop.run(thread)

      yield* loop.requestContinuation(thread, InputId.make('continue-truncated-answer'))

      yield* loop.run(thread)

      return { result, failed, events: yield* store.read(thread) }
    }),
  )

  expect(result).toMatchObject({
    _tag: 'Failure',
    failure: { _tag: 'ProviderError', reason: 'OutputLimitReached' },
  })

  expect(failed.slice(2)).toMatchObject([
    { _tag: 'ItemCompleted', item: { _tag: 'AssistantText', text: 'partial' } },
    { _tag: 'ResponseEnded', decision: 'OutputLimitReached', usage },
    { _tag: 'RunEnded', failure: { reason: 'OutputLimitReached' } },
  ])

  const resumed = provider.requestAt(1)

  expect(resumed.runId).not.toBe(provider.requestAt(0).runId)

  expect(resumed.messages.at(-2)).toMatchObject({
    _tag: 'ModelResponse',
    items: [{ _tag: 'AssistantText', text: 'partial' }],
  })

  expect(events.slice(failed.length)).toMatchObject([
    { _tag: 'InputQueued', continuation: true },
    { _tag: 'InputAccepted', runId: resumed.runId },
    { _tag: 'ResponseEnded', decision: 'End' },
    { _tag: 'RunEnded', runId: resumed.runId },
  ])
})

const readCell = { code: 'await tools.read({})' }

test('discards an open item at the output limit and runs closed tool calls', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(
        toolCall('exec', 'cell', readCell),
        { _tag: 'TextDelta', text: 'truncated' } satisfies ProviderEvent,
        responseEnded('Length'),
      ),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [testTool('read', { lockMode: 'shared', run: () => Effect.succeed('kept') })],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'read this', 'Interrupt')

      yield* loop.run(thread)

      return yield* store.read(thread)
    }),
  )

  expect(
    events.filter((event) => event._tag === 'ItemCompleted').map((event) => event.item._tag),
  ).toEqual(['ToolCall'])

  expect(JSON.stringify(events)).not.toContain('truncated')

  expect(events.find((event) => event._tag === 'ResponseEnded')?.decision).toBe('Continue')

  expect(events.filter((event) => event._tag === 'ToolCallFinished' && event.nested)).toMatchObject(
    [{ nested: { line: 1 }, outcome: { _tag: 'Completed', content: 'kept' } }],
  )

  expect(provider.requestAt(1).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'read this' },
    {
      _tag: 'ModelResponse',
      responseId: provider.requestAt(0).responseId,
      items: [
        {
          _tag: 'ToolCall',
          name: 'exec',
          toolCallId: ToolCallId.make('cell'),
          arguments: readCell,
        },
      ],
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('cell'),
      outcome: { _tag: 'Completed', content: 'Script completed.\nkept' },
    },
  ])
})

test('resumes a failed provider response from committed items', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(assistantText('saved'), toolCall('exec', 'cell', readCell), {
        _tag: 'TextDelta',
        text: 'incomplete',
      } satisfies ProviderEvent).pipe(
        Stream.concat(
          Stream.fail(
            new ProviderError({ reason: 'ProviderUnavailable', message: 'Fixture stream failed.' }),
          ),
        ),
      ),
    stop,
  ])

  const { failure, events } = await runWithLoop(
    provider.layer,
    [testTool('read', { lockMode: 'shared', run: () => Effect.succeed('kept') })],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'read this', 'Interrupt')

      const failure = yield* loop.run(thread).pipe(Effect.flip)

      yield* loop.run(thread)

      return { failure, events: yield* store.read(thread) }
    }),
  )

  expect(failure._tag).toBe('ProviderError')

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallStarted' ? [event.nested?.name ?? String(event.toolCallId)] : [],
    ),
  ).toEqual(['cell', 'read'])

  expect(provider.requestAt(1).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'read this' },
    {
      _tag: 'ModelResponse',
      responseId: provider.requestAt(0).responseId,
      items: [
        { _tag: 'AssistantText', text: 'saved' },
        {
          _tag: 'ToolCall',
          name: 'exec',
          toolCallId: ToolCallId.make('cell'),
          arguments: readCell,
        },
      ],
    },
    {
      _tag: 'ToolResult',
      toolCallId: ToolCallId.make('cell'),
      outcome: { _tag: 'Completed', content: 'Script completed.\nkept' },
    },
  ])
})
