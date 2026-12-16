import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { projectWork } from './timeline.ts'

const runId = RunId.make('review')
const responseId = ResponseId.make('answer')

const accept = (id: RunId): ThreadEventData => ({
  _tag: 'InputAccepted',
  inputId: InputId.make(id),
  runId: id,
})

const response = {
  _tag: 'ResponseEnded',
  runId,
  responseId,
  promptCharacters: 200,
  model: 'stub',
  usage: { input: 80, cacheRead: 200, cacheWrite: 20, cacheWriteOneHour: 5, output: 100 },
} as const

const text = (value: string) =>
  ({
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'AssistantText', text: value },
  }) as const

const project = (events: ReadonlyArray<ThreadEventData>) =>
  projectWork(events.map((event, i) => ({ ...event, sequence: i + 1, recordedAt: i * 60_000 })))

test('marks only final parts for Zen and attaches usage to the last one, not trailing commentary', () => {
  const phased = (value: string, phase: 'Commentary' | 'PartialAnswer' | 'FinalAnswer') => {
    const event = text(value)

    return { ...event, item: { ...event.item, phase } }
  }

  const { timeline } = project([
    accept(runId),
    text('Unphased'),
    phased('Draft', 'PartialAnswer'),
    phased('First', 'FinalAnswer'),
    phased('Second', 'FinalAnswer'),
    phased('Aside', 'Commentary'),
    { ...response, decision: 'End' },
    { _tag: 'RunEnded', runId },
  ])

  expect(
    timeline.flatMap((entry) =>
      entry._tag === 'Message' ? [[entry.text, entry.final, entry.runUsage]] : [],
    ),
  ).toEqual([
    ['Unphased', undefined, undefined],
    ['Draft', undefined, undefined],
    ['First', true, undefined],
    [
      'Second',
      true,
      { inputTokens: 300, outputTokens: 100, cacheReadTokens: 200, cacheWriteTokens: 20 },
    ],
    ['Aside', undefined, undefined],
  ])
})

test('does not attribute retry latency to the first request or discard latency on later retries', () => {
  const retry = {
    _tag: 'ResponseRetryScheduled',
    runId,
    responseId: ResponseId.make('failed'),
    reason: 'TransportFailed',
    attempt: 1,
    retryAt: 1000,
  } as const

  const timed = { ...response, timing: { timeToFirstTokenMs: 250, generationMs: 500 } }

  expect(project([accept(runId), retry, timed]).runUsage).toEqual({
    inputTokens: 300,
    outputTokens: 100,
    cacheReadTokens: 200,
    cacheWriteTokens: 20,
    tokensPerSecond: 200,
  })

  expect(project([accept(runId), timed, retry]).runUsage?.timeToFirstTokenMs).toBe(250)
})

test('sums completed requests and weights their rates by generation time, not elapsed run time', () => {
  const working = [
    accept(runId),
    {
      ...response,
      responseId: ResponseId.make('search'),
      timing: { timeToFirstTokenMs: 630, generationMs: 1000 },
    },
  ]

  expect(project(working).runUsage).toEqual({
    inputTokens: 300,
    outputTokens: 100,
    cacheReadTokens: 200,
    cacheWriteTokens: 20,
    tokensPerSecond: 100,
    timeToFirstTokenMs: 630,
  })

  const next = project([
    ...working,
    text('First part.'),
    text('Last part.'),
    { ...response, timing: { timeToFirstTokenMs: 200, generationMs: 3000 } },
    { _tag: 'RunEnded', runId },
    accept(RunId.make('follow-up')),
  ])

  expect(next.runUsage).toBeUndefined()

  expect(next.timeline.map((entry) => entry._tag === 'Message' && entry.runUsage)).toEqual([
    undefined,
    {
      inputTokens: 600,
      outputTokens: 200,
      cacheReadTokens: 400,
      cacheWriteTokens: 40,
      tokensPerSecond: 50,
      timeToFirstTokenMs: 630,
    },
  ])
})

test('preserves first-token latency without inventing token totals or a rate', () => {
  const unmeasured = {
    ...response,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }

  expect(project([accept(runId), unmeasured]).runUsage).toBeUndefined()

  const timed = { ...unmeasured, timing: { timeToFirstTokenMs: 0, generationMs: 650 } }

  expect(project([accept(runId), timed]).runUsage).toEqual({ timeToFirstTokenMs: 0 })
})

test('keeps untimed usage out of the speed calculation and omits unknown first-token latency', () => {
  const mixed = project([
    accept(runId),
    { ...response, responseId: ResponseId.make('legacy') },
    { ...response, timing: { timeToFirstTokenMs: 120, generationMs: 2000 } },
  ])

  expect(mixed.runUsage).toEqual({
    inputTokens: 600,
    outputTokens: 200,
    cacheReadTokens: 400,
    cacheWriteTokens: 40,
    tokensPerSecond: 50,
  })
})

test('keeps the final answer of a run that ends after a thread store pause', () => {
  const { timeline } = project([
    accept(runId),
    text('Saved answer'),
    { ...response, decision: 'End', outcome: { _tag: 'Completed' } },
    {
      _tag: 'RunPaused',
      runId,
      reason: 'ThreadStoreFailed',
      message: 'The agent loop could not read or write the thread history.',
    },
    { _tag: 'RunEnded', runId },
  ])

  expect(
    timeline.flatMap((entry) => (entry._tag === 'Message' ? [[entry.text, entry.final]] : [])),
  ).toEqual([['Saved answer', true]])
})
