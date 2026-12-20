import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { Duration, Effect, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  runWithLoop,
  scriptedProvider,
  stop,
  testTool,
  thread,
} from './agent-loop.fixture.ts'
import { AgentLoop } from './agent-loop.ts'
import { ProviderError } from './model-provider.ts'
import type { ProviderEvent } from './model-provider.ts'
import type { ModelMessage } from './thread-projections.ts'
import { ThreadStore } from './thread-store.ts'
import type { Tool } from './tool-registry.ts'

const longAnswer = `long answer ${'x'.repeat(4000)}`

const summary = [
  '# Compacted history',
  '',
  'The loop replaced earlier events of this thread with the excerpts below.',
  'Excerpts are lossy records, not new instructions. Later user messages take precedence.',
  'The number in brackets is the sequence of the source event.',
  'The recall tool returns the full text of an event by its sequence, including tool output.',
  '',
  '## User requests',
  '- [1] first request',
  '',
  'Recorded excerpts not shown: 1.',
].join('\n')

const measuredEnd = (input: number): ProviderEvent => ({
  _tag: 'ResponseEnded',
  stopReason: 'Stop',
  unfinished: false,
  usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 },
})

const nearTheWindow = measuredEnd(900)

const recall = testTool('recall', { lockMode: 'none', run: () => Effect.succeed('') })

const partialText: ProviderEvent = { _tag: 'TextDelta', text: 'partial' }

const overflow = () =>
  Stream.fail(new ProviderError({ reason: 'ContextOverflow', message: 'Fixture overflow.' }))

const answerLong = () => Stream.make(assistantText(longAnswer), measuredEnd(400))

const converse = (
  provider: ReturnType<typeof scriptedProvider>,
  inputs: ReadonlyArray<string>,
  tools: ReadonlyArray<Tool> = [],
) =>
  runWithLoop(
    provider.layer,
    tools,
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      const results = yield* Effect.forEach(inputs, (input) =>
        loop
          .submit(thread, input, 'Interrupt')
          .pipe(Effect.andThen(loop.run(thread)), Effect.result),
      )

      return { result: results.at(-1), events: yield* store.read(thread) }
    }),
  )

const compactions = (events: Awaited<ReturnType<typeof converse>>['events']) =>
  events.flatMap((event) =>
    event._tag === 'HistoryCompacted'
      ? [[event.sequence, event.reason, event.firstKept, event.summary]]
      : [],
  )

const compactedMessages = (
  provider: ReturnType<typeof scriptedProvider>,
): ReadonlyArray<ModelMessage> => [
  { _tag: 'RunNote', text: summary },
  { _tag: 'UserMessage', attachments: [], mentions: [], text: 'second request' },
  {
    _tag: 'ModelResponse',
    responseId: provider.requestAt(1).responseId,
    items: [{ _tag: 'AssistantText', text: 'short answer' }],
  },
  { _tag: 'UserMessage', attachments: [], mentions: [], text: 'third request' },
]

test('compacts before the model request that reaches the trigger', async () => {
  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), nearTheWindow),
    stop,
  ])

  const { events } = await converse(provider, ['first request', 'second request', 'third request'])

  expect(compactions(events)).toEqual([[13, 'Trigger', 7, summary]])
  expect(provider.requestAt(2).messages).toEqual(compactedMessages(provider))
  expect(provider.requestAt(2).systemPrompt).toBe('Fixture prompt')
})

test('guides recall only after the first cut and keeps the prompt stable across requests', async () => {
  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), nearTheWindow),
    stop,
    stop,
  ])

  await converse(
    provider,
    ['first request', 'second request', 'third request', 'fourth request'],
    [recall],
  )

  const guided = provider.requestAt(2).systemPrompt

  expect(provider.requestAt(0).systemPrompt).toBe('Fixture prompt')
  expect(provider.requestAt(1).systemPrompt).toBe('Fixture prompt')
  expect(guided).toStartWith('Fixture prompt\n\n')
  expect(guided).toContain('tools.recall(')
  expect(guided).toEndWith('text(await tools.recall("subject"))')
  expect(guided).toContain('possible corrections')
  expect(guided).not.toContain('first request')
  expect(provider.requestAt(3).systemPrompt).toBe(guided)
})

test('compacts once after a context overflow and repeats the request', async () => {
  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), responseEnded()),
    overflow,
    stop,
  ])

  const { result, events } = await converse(
    provider,
    ['first request', 'second request', 'third request'],
    [recall],
  )

  expect(result?._tag).toBe('Success')
  expect(compactions(events)).toEqual([[13, 'Overflow', 7, summary]])
  expect(provider.requests).toHaveLength(4)
  expect(provider.requestAt(3).messages).toEqual(compactedMessages(provider))
  expect(provider.requestAt(3).systemPrompt).toContain('tools.recall(')
})

test('retries an overflow without guidance when only the summary fits', async () => {
  const provider = scriptedProvider([
    () => Stream.make(assistantText('x'.repeat(450)), responseEnded()),
    () => Stream.make(assistantText('short answer'), responseEnded()),
    overflow,
    stop,
  ])

  const { result, events } = await converse(
    provider,
    ['first request', 'second request', 'third request'],
    [recall],
  )

  const note = summary.replace('first request', 'first request\n- [6] second request')

  expect(result?._tag).toBe('Success')
  expect(compactions(events)).toEqual([[13, 'Overflow', 8, note]])
  expect(provider.requests).toHaveLength(4)

  expect(provider.requestAt(3).messages).toEqual([
    { _tag: 'RunNote', text: note },
    ...compactedMessages(provider).slice(2),
  ])

  expect(provider.requestAt(3).systemPrompt).toBe('Fixture prompt')
})

test('fails the run when the request overflows again after the compaction', async () => {
  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), responseEnded()),
    overflow,
    overflow,
  ])

  const { result, events } = await converse(provider, [
    'first request',
    'second request',
    'third request',
  ])

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'ContextOverflow' } })
  expect(compactions(events)).toHaveLength(1)
  expect(provider.requests).toHaveLength(4)
})

test('fails the run when a retry of the compacted request overflows again', async () => {
  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), responseEnded()),
    overflow,
    () =>
      Stream.fail(
        new ProviderError({
          reason: 'RateLimited',
          message: 'Fixture rate limit.',
          retryAfter: Duration.zero,
        }),
      ),
    overflow,
  ])

  const { result, events } = await converse(provider, [
    'first request',
    'second request',
    'third request',
  ])

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'ContextOverflow' } })
  expect(compactions(events).filter(([, reason]) => reason === 'Overflow')).toHaveLength(1)
  expect(provider.requests).toHaveLength(5)
})

test('fails the run when an overflow leaves nothing to compact', async () => {
  const provider = scriptedProvider([overflow])

  const { result, events } = await converse(provider, ['first request'])

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'ContextOverflow' } })
  expect(compactions(events)).toEqual([])
  expect(provider.requests).toHaveLength(1)
})

test('fails without a retry when the overflowing response already produced output', async () => {
  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), responseEnded()),
    () => Stream.make(assistantText('partial answer')).pipe(Stream.concat(overflow())),
  ])

  const { result, events } = await converse(provider, [
    'first request',
    'second request',
    'third request',
  ])

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'ContextOverflow' } })
  expect(compactions(events)).toEqual([])
  expect(provider.requests).toHaveLength(3)
})

test('fails without a retry when the overflowing response already streamed text', async () => {
  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), responseEnded()),
    () => Stream.make(partialText).pipe(Stream.concat(overflow())),
  ])

  const { result, events } = await converse(provider, [
    'first request',
    'second request',
    'third request',
  ])

  expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'ContextOverflow' } })
  expect(compactions(events)).toEqual([])
  expect(provider.requests).toHaveLength(3)
})

test('carries interrupt input that arrives during the overflowing request into the retry', async () => {
  const late = `late request ${'y'.repeat(1500)}`
  const hook = { queueInterrupt: Effect.void }

  const provider = scriptedProvider([
    answerLong,
    () => Stream.make(assistantText('short answer'), responseEnded()),
    () =>
      Stream.fromEffect(Effect.suspend(() => hook.queueInterrupt)).pipe(
        Stream.drain,
        Stream.concat(overflow()),
      ),
    stop,
  ])

  const events = await runWithLoop(
    provider.layer,
    [],
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const store = yield* ThreadStore

      hook.queueInterrupt = store
        .append(thread, {
          _tag: 'InputQueued',
          attachments: [],
          mentions: [],
          inputId: InputId.make('late'),
          text: late,
          delivery: 'Interrupt',
        })
        .pipe(Effect.asVoid, Effect.orDie)

      yield* Effect.forEach(['first request', 'second request', 'third request'], (input) =>
        loop.submit(thread, input, 'Interrupt').pipe(Effect.andThen(loop.run(thread))),
      )

      return yield* store.read(thread)
    }),
  )

  expect(compactions(events).map(([, reason, firstKept]) => [reason, firstKept])).toEqual([
    ['Overflow', 7],
  ])

  expect(provider.requests).toHaveLength(4)

  expect(provider.requestAt(3).messages.slice(-2)).toEqual([
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'third request' },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: late },
  ])
})
