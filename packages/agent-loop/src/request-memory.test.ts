import { expect, test } from 'bun:test'

import { Deferred, Duration, Effect, Fiber, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  agentLoopLayer,
  answer,
  assistantText,
  loopLayer,
  overflow,
  responseEnded,
  scriptedProvider,
  signal,
  stop,
  stubModel,
  submitAndRead,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { MemoryReader } from './context-memory.ts'
import type { VisibleMemory } from './context-memory.ts'
import { ProviderError } from './model-provider.ts'
import type { ModelRequest } from './model-provider.ts'
import { requestMemory } from './request-memory.ts'
import { TaskDelegation } from './task-delegation.ts'
import { ThreadStore } from './thread-store.ts'
import { ToolFailure } from './tool-registry.ts'
import type { DecisionTool } from './tool-registry.ts'

const model = { ...stubModel, provider: 'Claude' as const, contextWindow: 32_000 }

const snapshot: VisibleMemory = {
  history: 'Private',
  workerScope: 'project-grant',
  entries: [
    {
      id: 'decision-7',
      topic: 'D7',
      text: 'Match the new style.',
      kind: 'Decision',
      scope: 'project',
      available: true,
      source: null,
      updatedAt: 0,
    },
  ],
}

const decisionMemory = (version: string, text: string): VisibleMemory => ({
  history: 'Private',
  decisionAccess: { project: 'project', version },
  entries: snapshot.entries.map((entry) => ({ ...entry, text })),
})

const coordinatorLayer = (
  provider: ReturnType<typeof scriptedProvider>,
  read: (store: ThreadStore['Service']) => MemoryReader['Service'],
  decide: DecisionTool,
) =>
  agentLoopLayer({
    provider: provider.layer,
    settings: { model: 'stub', thinking: 'low', speed: 'fast', systemPrompt: 'Fixture prompt' },
    loop: Layer.effect(AgentLoop, AgentLoop.make(undefined, decide)).pipe(
      Layer.provide([
        Layer.effect(MemoryReader, Effect.map(ThreadStore, read)),
        TaskDelegation.layer(),
      ]),
    ),
  })

const proposalTool = (current: () => VisibleMemory | undefined): DecisionTool => ({
  definition: testTool('decide', { lockMode: 'none', run: () => Effect.succeed(null) }).definition,
  bind: ({ project, version }) =>
    testTool('decide', {
      lockMode: 'none',
      run: () =>
        Effect.suspend(() => {
          const access = current()?.decisionAccess

          return access?.project === project && access.version === version
            ? Effect.succeed('Draft staged.')
            : Effect.fail(new ToolFailure({ message: 'Decision access changed.' }))
        }),
    }),
})

const transient = (retryAfter: Duration.Duration) =>
  Stream.fail(new ProviderError({ reason: 'StreamFailed', message: 'Retry', retryAfter }))

const changeDuringRetry = <E>(
  layer: Layer.Layer<AgentLoop | ThreadStore, E>,
  prepared: Deferred.Deferred<void>,
  change: () => void,
) =>
  Effect.gen(function* () {
    const running = yield* submitAndRead('Check the draft.').pipe(Effect.forkChild)

    yield* Deferred.await(prepared)

    change()

    yield* TestClock.adjust('2 seconds')

    return yield* Fiber.join(running)
  }).pipe(
    Effect.provide(TestClock.layer()),
    Effect.scoped,
    Effect.provide(layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const dispatch = (request: ModelRequest) =>
  Stream.fromEffectDrain(request.authorize ?? Effect.die('Missing dispatch check'))

const history: ModelRequest['messages'] = [
  { _tag: 'UserMessage', text: 'Check the draft.', attachments: [], mentions: [] },
]

test('retiring the last decision keeps the worker grant with no records and no note', () =>
  Effect.gen(function* () {
    let visible = snapshot

    const memory = yield* requestMemory(
      thread,
      Option.some(model),
      () => Effect.sync(() => visible),
      true,
    )

    const { context: before } = yield* memory.include(history, false)

    expect(before.messages).toHaveLength(2)

    visible = { ...snapshot, entries: [] }

    const { context } = yield* memory.refresh(history)

    expect(context.workerDecisions).toEqual({ scope: 'project-grant', records: [] })
    expect(context.memory).toBeUndefined()
    expect(context.messages).toEqual(history)
  }).pipe(Effect.runPromise))

test('a truncated worker snapshot keeps its grant but offers no records for an update', () =>
  Effect.gen(function* () {
    const visible: VisibleMemory = {
      ...snapshot,
      entries: Array.from({ length: 8 }, (_, index) => ({
        id: `decision-${index + 1}`,
        topic: `D${index + 1}`,
        text: 'd'.repeat(960),
        kind: 'Decision',
        scope: 'project',
        available: true,
        source: null,
        updatedAt: 0,
      })),
    }

    const memory = yield* requestMemory(
      thread,
      Option.some({ ...model, contextWindow: 100_000 }),
      () => Effect.succeed(visible),
      true,
    )

    const { context } = yield* memory.include(history, false)

    expect(context.workerDecisions).toEqual({ scope: 'project-grant' })
    expect(context.memory?.decisions).toBe(5)

    expect(context.messages[0]).toMatchObject({
      _tag: 'RunNote',
      memory: true,
      text: expect.stringContaining('Some approved context was omitted.'),
    })
  }).pipe(Effect.runPromise))

test('a delayed retry refreshes its request even when preparing it outlasts the delay', async () => {
  let visible = decisionMemory('before', 'Follow the old style.')
  let retrying = false

  const provider = scriptedProvider(
    [
      () => {
        retrying = true

        return transient(Duration.seconds(2))
      },
      (request) => Stream.concat(dispatch(request), Stream.make(responseEnded())),
      stop,
    ],
    [model],
  )

  const read = () =>
    Effect.gen(function* () {
      const current = visible

      if (retrying) {
        retrying = false

        visible = decisionMemory('after', 'Follow the new style.')

        yield* TestClock.adjust('3 seconds')
      }

      return current
    })

  const events = await submitAndRead('Check the draft.').pipe(
    Effect.provide(TestClock.layer()),
    Effect.scoped,
    Effect.provide(
      coordinatorLayer(
        provider,
        () => read,
        proposalTool(() => visible),
      ),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(
    events.flatMap((event) => (event._tag === 'ResponseRetryScheduled' ? [event.reason] : [])),
  ).toEqual(['StreamFailed'])

  expect(JSON.stringify(provider.requestAt(1).messages)).toContain('Follow the new style.')
})

test('the last retry dispatches and runs decide against the new coordinator snapshot', async () => {
  const prepared = Deferred.makeUnsafe<void>()
  let visible = decisionMemory('before', 'Follow the old style.')
  let lastRetry = false

  const provider = scriptedProvider(
    [
      () => transient(Duration.zero),
      () => transient(Duration.zero),
      () => {
        lastRetry = true

        return transient(Duration.seconds(2))
      },
      (request) =>
        Stream.concat(
          dispatch(request),
          Stream.make(toolCall('decide', 'draft'), responseEnded('ToolUse')),
        ),
      stop,
    ],
    [model],
  )

  const read = () =>
    Effect.suspend(() =>
      lastRetry ? Effect.as(signal(prepared), visible) : Effect.succeed(visible),
    )

  const events = await changeDuringRetry(
    coordinatorLayer(
      provider,
      () => read,
      proposalTool(() => visible),
    ),
    prepared,
    () => {
      visible = decisionMemory('after', 'Follow the new style.')
    },
  )

  const retried = provider.requestAt(3)

  expect(retried.tools.map(({ name }) => name)).toContain('decide')
  expect(JSON.stringify(retried.messages)).toContain('Follow the new style.')
  expect(JSON.stringify(retried.messages)).not.toContain('Follow the old style.')

  expect(
    events.flatMap((event) =>
      event._tag === 'ResponseRetryScheduled' ? [[event.attempt, event.reason]] : [],
    ),
  ).toEqual([
    [1, 'StreamFailed'],
    [2, 'StreamFailed'],
    [3, 'StreamFailed'],
  ])

  expect(
    events.flatMap((event) => (event._tag === 'ToolCallFinished' ? [event.outcome] : [])),
  ).toEqual([{ _tag: 'Completed', content: 'Draft staged.' }])
})

test('compaction picks up newly granted coordinator access for decide', async () => {
  const renewed = decisionMemory('granted', 'Keep compact records.')
  let visible: VisibleMemory | undefined

  const measured = {
    ...responseEnded(),
    usage: { input: 1800, output: 10, cacheRead: 0, cacheWrite: 0 },
  }

  const provider = scriptedProvider(
    [
      answer('x'.repeat(8000)),
      () => Stream.make(assistantText('A short answer.'), measured),
      (request) =>
        Stream.concat(dispatch(request), Stream.make(toolCall('decide'), responseEnded('ToolUse'))),
      stop,
    ],
    [{ ...stubModel, contextWindow: 2048 }],
  )

  const read =
    (store: ThreadStore['Service']): MemoryReader['Service'] =>
    (id) =>
      store.read(id).pipe(
        Effect.orDie,
        Effect.map((events) => {
          visible = events.some((event) => event._tag === 'HistoryCompacted') ? renewed : undefined

          return visible
        }),
      )

  const events = await Effect.gen(function* () {
    yield* submitAndRead('First request.')

    yield* submitAndRead('Second request.')

    return yield* submitAndRead('Third request.')
  }).pipe(
    Effect.scoped,
    Effect.provide(
      coordinatorLayer(
        provider,
        read,
        proposalTool(() => visible),
      ),
    ),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(events.map(({ _tag }) => _tag)).toContain('HistoryCompacted')
  expect(provider.requestAt(1).tools.map(({ name }) => name)).not.toContain('decide')
  expect(provider.requestAt(2).tools.map(({ name }) => name)).toContain('decide')
  expect(JSON.stringify(provider.requestAt(2).messages)).toContain('Keep compact records.')

  expect(
    events.flatMap((event) => (event._tag === 'ToolCallFinished' ? [event.outcome] : [])),
  ).toEqual([{ _tag: 'Completed', content: 'Draft staged.' }])
})

test('a coordinator revocation after refresh blocks dispatch and removes decide from the next retry', async () => {
  const prepared = Deferred.makeUnsafe<void>()
  let visible: VisibleMemory | undefined = decisionMemory('before', 'Follow the old style.')
  let retry = false

  const provider = scriptedProvider(
    [
      () => {
        retry = true

        return transient(Duration.seconds(2))
      },
      (request) => {
        visible = undefined

        return dispatch(request)
      },
      () => Stream.make(toolCall('decide', 'unadvertised-draft'), responseEnded('ToolUse')),
      stop,
    ],
    [model],
  )

  const read = () =>
    Effect.suspend(() => (retry ? Effect.as(signal(prepared), visible) : Effect.succeed(visible)))

  const events = await changeDuringRetry(
    coordinatorLayer(
      provider,
      () => read,
      proposalTool(() => visible),
    ),
    prepared,
    () => {
      visible = decisionMemory('refreshed', 'Follow the refreshed style.')
    },
  )

  expect(JSON.stringify(provider.requestAt(1).messages)).toContain('Follow the refreshed style.')
  expect(provider.requestAt(2).tools.map(({ name }) => name)).not.toContain('decide')

  expect(JSON.stringify(provider.requestAt(2).messages)).not.toContain(
    'Follow the refreshed style.',
  )

  expect(
    events.flatMap((event) => (event._tag === 'ResponseRetryScheduled' ? [event.reason] : [])),
  ).toEqual(['StreamFailed', 'ProviderFailed'])

  expect(
    events.flatMap((event) => (event._tag === 'ToolCallFinished' ? [event.outcome._tag] : [])),
  ).toEqual(['Failed'])

  expect(events.map(({ _tag }) => _tag)).not.toContain('ToolCallStarted')
})

test('a worker grant revoked at dispatch rebuilds before retry without the stale note or its charge', async () => {
  let visible: VisibleMemory | undefined = snapshot

  const provider = scriptedProvider(
    [
      (request) => {
        visible = undefined

        return Stream.fromEffectDrain(request.authorize ?? Effect.die('Missing dispatch check'))
      },
      stop,
    ],
    [model],
  )

  const memory = Layer.succeed(MemoryReader, () => Effect.sync(() => visible))

  const events = await submitAndRead('Check the summary.').pipe(
    Effect.scoped,
    Effect.provide(loopLayer(provider.layer, []).pipe(Layer.provide(memory))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(provider.requestAt(0).workerDecisions).toEqual({
    scope: 'project-grant',
    records: [
      {
        number: 7,
        line: '{"scope":"project","kind":"Decision","topic":"D7","text":"Match the new style."}',
      },
    ],
  })

  expect(provider.requestAt(1).workerDecisions).toBeUndefined()
  expect(JSON.stringify(provider.requestAt(1))).not.toContain('Match the new style.')
  expect(JSON.stringify(events)).not.toContain('Match the new style.')

  expect(
    events.flatMap((event) => (event._tag === 'ResponseEnded' ? [event.decisionCharacters] : [])),
  ).toEqual([undefined])
})

test('overflow drops decisions added during retry backoff even with no further compaction possible', async () => {
  const prepared = Deferred.makeUnsafe<void>()
  let visible: VisibleMemory | undefined
  let waiting = false

  const provider = scriptedProvider(
    [
      () => {
        waiting = true

        return Stream.fail(new ProviderError({ reason: 'StreamFailed', message: 'Retry' }))
      },
      overflow,
      answer('Done.'),
    ],
    [model],
  )

  const memory = Layer.succeed(MemoryReader, () =>
    Effect.suspend(() =>
      waiting ? Effect.as(signal(prepared), visible) : Effect.succeed(visible),
    ),
  )

  const events = await changeDuringRetry(
    loopLayer(provider.layer, []).pipe(Layer.provide(memory)),
    prepared,
    () => {
      visible = snapshot
    },
  )

  expect(provider.requestAt(1).memory).toMatchObject({ decisions: 1 })

  expect(provider.requestAt(2).messages).toEqual([
    { _tag: 'UserMessage', text: 'Check the draft.', attachments: [], mentions: [] },
  ])

  expect(provider.requestAt(2).workerDecisions).toBeUndefined()
  expect(events.filter((event) => event._tag === 'HistoryCompacted')).toEqual([])
})
