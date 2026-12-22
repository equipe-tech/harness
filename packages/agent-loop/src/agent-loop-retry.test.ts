import { expect, test } from 'bun:test'

import { ToolCallId } from '@harness/contracts/ids'
import { Deferred, Duration, Effect, Fiber, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  assistantText,
  loopLayer,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  signal,
  stop,
  testTool,
  thread,
  toolCall,
  withOtherProvider,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { MemoryReader } from './context-memory.ts'
import { ProviderError } from './model-provider.ts'
import type { ProviderEvent } from './model-provider.ts'
import { ThreadStore } from './thread-store.ts'

const streamFailed = Stream.fail(
  new ProviderError({ reason: 'StreamFailed', message: 'Fixture stream failed.' }),
)

const rateLimitedWithoutWait = Stream.fail(
  new ProviderError({
    reason: 'RateLimited',
    message: 'Fixture rate limit.',
    retryAfter: Duration.zero,
  }),
)

const afterOneSecond = (
  ready: Deferred.Deferred<void>,
  events: Stream.Stream<ProviderEvent, ProviderError>,
) =>
  Stream.fromEffect(signal(ready).pipe(Effect.andThen(Effect.sleep('1 second')))).pipe(
    Stream.drain,
    Stream.concat(events),
  )

const readTool = testTool('read', { lockMode: 'shared', run: () => Effect.succeed('kept') })

const readCell = { code: 'await tools.read({})' }

test('retries a failed response after its wait and continues from the closed items', async () => {
  const ready = Deferred.makeUnsafe<void>()
  const scheduled = Deferred.makeUnsafe<void>()
  const openDraft: ProviderEvent = { _tag: 'TextDelta', text: 'incomplete' }

  const provider = scriptedProvider([
    () =>
      afterOneSecond(
        ready,
        Stream.make(assistantText('saved'), toolCall('exec', 'cell', readCell), openDraft).pipe(
          Stream.concat(streamFailed),
        ),
      ),
    stop,
  ])

  const signalledStore = Layer.effect(
    ThreadStore,
    ThreadStore.use((store) =>
      Effect.succeed(
        ThreadStore.of({
          ...store,
          append: (id, event) =>
            store
              .append(id, event)
              .pipe(
                Effect.tap(() =>
                  event._tag === 'ResponseRetryScheduled' ? signal(scheduled) : Effect.void,
                ),
              ),
        }),
      ),
    ),
  ).pipe(Layer.provide(ThreadStore.sqlite(':memory:')))

  const { beforeWaitEnds, events } = await Effect.gen(function* () {
    const loop = yield* AgentLoop
    const store = yield* ThreadStore

    yield* loop.submit(thread, 'read this', 'Interrupt')

    const running = yield* loop.run(thread).pipe(Effect.forkChild)

    yield* Deferred.await(ready)

    yield* TestClock.adjust('1 second')

    yield* Deferred.await(scheduled)

    yield* TestClock.adjust('999 millis')

    const beforeWaitEnds = provider.requests.length

    yield* TestClock.adjust('1001 millis')

    yield* Fiber.join(running)

    return { beforeWaitEnds, events: yield* store.read(thread) }
  }).pipe(
    Effect.provide(TestClock.layer()),
    Effect.scoped,
    Effect.provide(loopLayer(provider.layer, [readTool], signalledStore)),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  const failed = provider.requestAt(0)
  const retry = provider.requestAt(1)
  const scheduledEvents = events.filter((event) => event._tag === 'ResponseRetryScheduled')

  expect(beforeWaitEnds).toBe(1)

  expect(scheduledEvents).toMatchObject([
    { runId: failed.runId, responseId: failed.responseId, reason: 'StreamFailed', attempt: 1 },
  ])

  expect(scheduledEvents.map(({ retryAt }) => retryAt >= 2000 && retryAt <= 3000)).toEqual([true])
  expect(retry.runId).toBe(failed.runId)

  expect(retry.messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'read this' },
    {
      _tag: 'ModelResponse',
      responseId: failed.responseId,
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

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallStarted' ? [event.nested?.name ?? String(event.toolCallId)] : [],
    ),
  ).toEqual(['cell', 'read'])

  expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', runId: failed.runId })
})

test('retries an unconfirmed account on the same run and reads the reason from history', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.fail(
        new ProviderError({
          reason: 'AccountCheckFailed',
          message: 'Unverified sign-in.',
          retryAfter: Duration.zero,
        }),
      ),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'continue', 'Interrupt')

      yield* loop.run(thread)

      return yield* store.read(thread)
    }),
  )

  const { runId, responseId } = provider.requestAt(0)

  expect(provider.requestAt(1).runId).toBe(runId)

  expect(events.filter((event) => event._tag === 'ResponseRetryScheduled')).toMatchObject([
    { runId, responseId, reason: 'AccountCheckFailed', attempt: 1 },
  ])

  expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
})

test('retries a stream that ends without a response end from the closed item', async () => {
  const ready = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => afterOneSecond(ready, Stream.make(assistantText('persisted answer'))),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'answer this', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkChild)

      yield* Deferred.await(ready)

      yield* TestClock.adjust('3 seconds')

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  const failed = provider.requestAt(0)

  expect(events.filter((event) => event._tag === 'ResponseRetryScheduled')).toMatchObject([
    { responseId: failed.responseId, reason: 'MissingResponseEnd', attempt: 1 },
  ])

  expect(provider.requestAt(1).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'answer this' },
    {
      _tag: 'ModelResponse',
      responseId: failed.responseId,
      items: [{ _tag: 'AssistantText', text: 'persisted answer' }],
    },
  ])

  expect(provider.requestAt(1).runId).toBe(failed.runId)
  expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', runId: failed.runId })
})

test('a retry omits notes that the user turned off while it waited', async () => {
  const prepared = Deferred.makeUnsafe<void>()
  let enabled = true
  let reads = 0

  const memory = Layer.succeed(MemoryReader, () =>
    Effect.gen(function* () {
      const visible = enabled

      reads++

      if (reads === 2) {
        yield* signal(prepared)
      }

      return visible
        ? {
            history: 'Private' as const,
            entries: [
              {
                id: 'units',
                scope: 'personal' as const,
                kind: 'Preference' as const,
                topic: 'Units',
                text: 'Prefer metric units',
                source: null,
                updatedAt: 0,
                available: true,
              },
            ],
          }
        : undefined
    }),
  )

  const provider = scriptedProvider(
    [() => streamFailed, stop],
    withOtherProvider.map((model) => ({ ...model, contextWindow: 64_000 })),
  )

  await Effect.gen(function* () {
    const loop = yield* AgentLoop

    yield* loop.submit(thread, 'measure this', 'Interrupt')

    const running = yield* loop.run(thread).pipe(Effect.forkChild)

    yield* Deferred.await(prepared)

    enabled = false

    yield* TestClock.adjust('3 seconds')

    yield* Fiber.join(running)
  }).pipe(
    Effect.provide(TestClock.layer()),
    Effect.scoped,
    Effect.provide(loopLayer(provider.layer, []).pipe(Layer.provide(memory))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(JSON.stringify(provider.requestAt(0).messages)).toContain('Prefer metric units')

  expect(provider.requestAt(1).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'measure this' },
  ])

  expect(provider.requestAt(1).memory).toBeUndefined()
})

test('rejects a tool call ID that a retry repeats and runs the tool once', async () => {
  const provider = scriptedProvider([
    () =>
      Stream.make(toolCall('exec', 'cell', readCell)).pipe(Stream.concat(rateLimitedWithoutWait)),
    () => Stream.make(toolCall('exec', 'cell', readCell), responseEnded('ToolUse')),
  ])

  const { failure, events } = await runWithLoop(
    provider.layer,
    [readTool],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'read this', 'Interrupt')

      return { failure: yield* Effect.flip(loop.run(thread)), events: yield* store.read(thread) }
    }),
  )

  expect(failure).toMatchObject({ _tag: 'ProviderError', reason: 'DuplicateToolCall' })
  expect(provider.requests).toHaveLength(2)

  expect(
    events.flatMap((event) =>
      event._tag === 'ToolCallStarted' ? [event.nested?.name ?? String(event.toolCallId)] : [],
    ),
  ).toEqual(['cell', 'read'])

  expect(
    events.filter((event) => event._tag === 'ItemCompleted').map((event) => event.item),
  ).toEqual([
    { _tag: 'ToolCall', name: 'exec', toolCallId: ToolCallId.make('cell'), arguments: readCell },
  ])
})

test('fails the run after three retries and leaves it open', async () => {
  const ready = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => afterOneSecond(ready, streamFailed),
    () => streamFailed,
    () => streamFailed,
    () =>
      Stream.fail(
        new ProviderError({
          reason: 'StreamFailed',
          message: 'Fixture stream failed. Provider diagnostic.',
          recordedMessage: 'Fixture stream failed.',
        }),
      ),
    stop,
  ])

  const { failure, events } = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'answer this', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.flip, Effect.forkChild)

      yield* Deferred.await(ready)

      yield* TestClock.adjust('1 hour')

      return { failure: yield* Fiber.join(running), events: yield* store.read(thread) }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(failure).toMatchObject({
    _tag: 'ProviderError',
    reason: 'StreamFailed',
    message: 'Fixture stream failed. Provider diagnostic.',
  })

  expect(provider.requests).toHaveLength(4)

  expect(events.map((event) => event._tag)).toEqual([
    'InputQueued',
    'InputAccepted',
    'ResponseRetryScheduled',
    'ResponseRetryScheduled',
    'ResponseRetryScheduled',
    'RunPaused',
  ])

  expect(events.at(-1)).toMatchObject({
    runId: provider.requestAt(0).runId,
    reason: 'StreamFailed',
    message: 'Fixture stream failed.',
  })
})

test('starts a new count of retries after a response ends', async () => {
  const ready = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => afterOneSecond(ready, streamFailed),
    () => streamFailed,
    () => streamFailed,
    () => Stream.make(toolCall('read'), responseEnded('ToolUse')),
    () => streamFailed,
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [readTool],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'read this', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkChild)

      yield* Deferred.await(ready)

      yield* TestClock.adjust('1 hour')

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(
    events.filter((event) => event._tag === 'ResponseRetryScheduled').map(({ attempt }) => attempt),
  ).toEqual([1, 2, 3, 1])

  expect(provider.requests).toHaveLength(6)
})

test('ends the wait and the run on a cancel', async () => {
  const ready = Deferred.makeUnsafe<void>()
  const provider = scriptedProvider([() => afterOneSecond(ready, streamFailed), stop])

  const events = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'answer this', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkChild)

      yield* Deferred.await(ready)

      yield* TestClock.adjust('1 second')

      yield* loop.cancel(thread)

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(events.map((event) => event._tag)).toEqual([
    'InputQueued',
    'InputAccepted',
    'ResponseRetryScheduled',
    'RunCancelled',
  ])

  expect(provider.requests).toHaveLength(1)
})

test('ends the wait for interrupt input and keeps the count of retries', async () => {
  const ready = Deferred.makeUnsafe<void>()
  const carried = Deferred.makeUnsafe<void>()

  const provider = scriptedProvider([
    () => afterOneSecond(ready, streamFailed),
    () => afterOneSecond(carried, streamFailed),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'answer this', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkChild)

      yield* Deferred.await(ready)

      yield* TestClock.adjust('1 second')

      yield* loop.submit(thread, 'a correction', 'Interrupt')

      yield* Deferred.await(carried)

      yield* TestClock.adjust('1 hour')

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(provider.requestAt(1).messages).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'answer this' },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'a correction' },
  ])

  expect(
    events.filter((event) => event._tag === 'ResponseRetryScheduled').map(({ attempt }) => attempt),
  ).toEqual([1, 2])
})

test('retries without a wait when interrupt input arrived before the failure settled', async () => {
  const ready = Deferred.makeUnsafe<void>()
  const entered = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const slowTool = testTool('slow', {
    lockMode: 'shared',
    run: () => signal(entered).pipe(Effect.andThen(Deferred.await(release)), Effect.as('done')),
  })

  const provider = scriptedProvider([
    () =>
      afterOneSecond(
        ready,
        Stream.make(toolCall('exec', 'cell', { code: 'await tools.slow({})' })).pipe(
          Stream.concat(streamFailed),
        ),
      ),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [slowTool],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      yield* loop.submit(thread, 'run the tool', 'Interrupt')

      const running = yield* loop.run(thread).pipe(Effect.forkChild)

      yield* Deferred.await(ready)

      yield* TestClock.adjust('1 second')

      yield* Deferred.await(entered)

      yield* loop.submit(thread, 'a correction', 'Interrupt')

      yield* signal(release)

      yield* Fiber.join(running)

      return yield* store.read(thread)
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(events.filter((event) => event._tag === 'ResponseRetryScheduled')).toMatchObject([
    { reason: 'StreamFailed', attempt: 1, retryAt: 1000 },
  ])

  expect(provider.requestAt(1).messages.at(-1)).toEqual({
    _tag: 'UserMessage',
    attachments: [],
    mentions: [],
    text: 'a correction',
  })
})
