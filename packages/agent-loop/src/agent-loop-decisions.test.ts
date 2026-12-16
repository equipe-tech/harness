import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { Delivery, ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, FileSystem, Stream } from 'effect'

import {
  assistantText,
  loopScenario,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  signal,
  stop,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ThreadStore } from './thread-store.ts'

const runId = RunId.make('original')
const initial = InputId.make('initial')
const followUp = InputId.make('follow-up')

const queued = (inputId: InputId, text: string, delivery: Delivery): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId,
  text,
  delivery,
  attachments: [],
  mentions: [],
})

const savedResponse = {
  _tag: 'ResponseEnded',
  runId,
  responseId: ResponseId.make('saved'),
  model: 'stub',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 10,
} as const

const runAndRead = Effect.gen(function* () {
  const loop = yield* AgentLoop
  const store = yield* ThreadStore
  const result = yield* Effect.result(loop.run(thread))

  return { result, events: yield* store.read(thread) }
})

const restart = (tail: ReadonlyArray<ThreadEventData>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const database = join(yield* fs.makeTempDirectoryScoped(), 'thread.sqlite')

    yield* ThreadStore.use((store) =>
      store.appendBatch(thread, [
        queued(initial, 'first input', 'Interrupt'),
        { _tag: 'InputAccepted', inputId: initial, runId },
        ...tail,
      ]),
    ).pipe(Effect.provide(ThreadStore.sqlite(database)))

    const provider = scriptedProvider([stop])
    const observed = yield* loopScenario(provider.layer, [], runAndRead, database)

    return { ...observed, provider }
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('restarts the same run with an interrupt accepted after a committed End', async () => {
  const interrupt = InputId.make('interrupt')

  const { provider, result } = await restart([
    { ...savedResponse, decision: 'End' },
    queued(interrupt, 'change course', 'Interrupt'),
    { _tag: 'InputAccepted', inputId: interrupt, runId },
  ])

  expect(result._tag).toBe('Success')

  expect(provider.requests).toMatchObject([
    {
      runId,
      messages: [
        { _tag: 'UserMessage', text: 'first input' },
        { _tag: 'UserMessage', text: 'change course' },
      ],
    },
  ])
})

test.each([
  ['DeadlineExpired', 'DeadlineExpired'],
  ['Refusal', 'Refusal'],
  ['Interrupted', 'ProviderInterrupted'],
  ['Unknown', 'UnknownOutcome'],
] as const)(
  'closes %s without another model request even after a tool',
  async (outcome, reason) => {
    const provider = scriptedProvider([
      () =>
        Stream.make(toolCall('ask', 'question', { questions: [{ question: 'Proceed?' }] }), {
          _tag: 'ResponseEnded',
          outcome: { _tag: outcome },
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        }),
    ])

    const { events, result } = await runWithLoop(
      provider.layer,
      [],
      AgentLoop.use((loop) => loop.submit(thread, 'begin', 'Interrupt')).pipe(
        Effect.andThen(runAndRead),
      ),
    )

    expect(provider.requests).toHaveLength(1)
    expect(result).toMatchObject({ _tag: 'Failure', failure: { reason } })

    expect(events.filter((event) => event._tag === 'ResponseEnded')).toMatchObject([
      { outcome: { _tag: outcome }, decision: reason, usage: { input: 1, output: 2 } },
    ])

    expect(events.some((event) => event._tag === 'QuestionAsked')).toBe(false)
    expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', failure: { reason } })
  },
)

const liveLimit = async () => {
  const started = Deferred.makeUnsafe<void>()
  const release = Deferred.makeUnsafe<void>()

  const waiting = signal(started).pipe(Effect.andThen(Deferred.await(release)))

  const provider = scriptedProvider([
    () =>
      Stream.fromEffectDrain(waiting).pipe(
        Stream.concat(Stream.make(assistantText('partial'), responseEnded('OutputLimit'))),
      ),
    stop,
  ])

  const observed = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop

      yield* loop.submit(thread, 'first input', 'Interrupt')

      const running = yield* runAndRead.pipe(Effect.forkScoped)

      yield* Deferred.await(started)

      yield* loop.submit(thread, 'next input', 'FollowUp', followUp)

      yield* signal(release)

      return yield* Fiber.join(running)
    }),
  )

  return { ...observed, truncated: provider.requestAt(0).runId, next: provider.requestAt(1) }
}

const recoveredLimit = async () => {
  const { provider, ...observed } = await restart([
    queued(followUp, 'next input', 'FollowUp'),
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: savedResponse.responseId,
      item: { _tag: 'AssistantText', text: 'partial' },
    },
    { ...savedResponse, decision: 'OutputLimitReached' },
  ])

  return { ...observed, truncated: runId, next: provider.requestAt(0) }
}

test.each([
  { phase: 'live', scenario: liveLimit },
  { phase: 'after restart', scenario: recoveredLimit },
])(
  'runs a queued follow-up in a fresh run after an output limit ($phase)',
  async ({ scenario }) => {
    const { truncated, next, events, result } = await scenario()

    expect(next.runId).not.toBe(truncated)

    expect(next.messages).toMatchObject([
      { _tag: 'UserMessage', text: 'first input' },
      { _tag: 'ModelResponse', items: [{ _tag: 'AssistantText', text: 'partial' }] },
      { _tag: 'UserMessage', text: 'next input' },
    ])

    expect(events.slice(-6)).toMatchObject([
      { _tag: 'ResponseEnded', runId: truncated, decision: 'OutputLimitReached' },
      { _tag: 'RunEnded', runId: truncated, failure: { reason: 'OutputLimitReached' } },
      { _tag: 'InputAccepted', runId: next.runId, inputId: followUp },
      { _tag: 'ResponseStarted', runId: next.runId },
      { _tag: 'ResponseEnded', runId: next.runId, decision: 'End' },
      { _tag: 'RunEnded', runId: next.runId },
    ])

    expect(events.at(-1)).not.toHaveProperty('failure')

    expect(result).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'ProviderError', reason: 'OutputLimitReached' },
    })
  },
)

test('fails a tool-use stop without a closed call instead of ending with its text', async () => {
  const provider = scriptedProvider([
    () => Stream.make(assistantText('I will run the tests next.'), responseEnded('ToolUse')),
    stop,
  ])

  const { events, result } = await runWithLoop(
    provider.layer,
    [],
    AgentLoop.use((loop) => loop.submit(thread, 'begin', 'Interrupt')).pipe(
      Effect.andThen(runAndRead),
    ),
  )

  expect(provider.requests).toHaveLength(1)
  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'UnknownOutcome' } })

  expect(events.filter((event) => event._tag === 'ResponseEnded')).toMatchObject([
    { outcome: { _tag: 'ToolUse' }, decision: 'UnknownOutcome' },
  ])

  expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', failure: { reason: 'UnknownOutcome' } })
})
