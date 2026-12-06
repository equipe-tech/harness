import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { RunObservation } from '@harness/thread-runtime/run-observation'
import { harnessRuntimeLayer, workToolServices } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, PubSub, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeTimeline } from './timeline.ts'

test('prints an unstreamed item even when it repeats the streamed text', () => {
  const threadId = ThreadId.make('thread')
  const responseId = ResponseId.make('response')
  const runId = RunId.make('run')
  const chunks: Array<string> = []

  const render = makeTimeline(
    {
      text: (text) => chunks.push(text),
      line: (line) => chunks.push(line),
    },
    () => 0,
    { streamDeltas: true },
  )

  render({ _tag: 'TextDelta', threadId, runId, responseId, text: 'Status: ' })

  render({ _tag: 'TextDelta', threadId, runId, responseId, text: 'ready.\n' })

  for (const sequence of [1, 2]) {
    render({
      _tag: 'EventAppended',
      threadId,
      event: {
        _tag: 'ItemCompleted',
        sequence,
        recordedAt: null,
        runId,
        responseId,
        item: { _tag: 'AssistantText', text: 'Status: ready.\n' },
      },
    })
  }

  expect(chunks).toEqual(['Status: ', 'ready.\n', 'Status: ready.\n'])
})

test('prints the seconds that remain before a scheduled retry', () => {
  const lines: Array<string> = []

  const render = makeTimeline(
    { text: () => undefined, line: (line) => lines.push(line) },
    () => 5000,
    { streamDeltas: true },
  )

  for (const [sequence, retryAt] of [
    [1, 6500],
    [2, 3000],
  ] as const) {
    render({
      _tag: 'EventAppended',
      threadId: ThreadId.make('thread'),
      event: {
        _tag: 'ResponseRetryScheduled',
        sequence,
        recordedAt: null,
        runId: RunId.make('run'),
        responseId: ResponseId.make('response'),
        reason: 'RateLimited',
        attempt: sequence,
        retryAt,
      },
    })
  }

  expect(lines).toEqual([
    'Model request failed (RateLimited). Retry 1 in 2s.',
    'Model request failed (RateLimited). Retry 2 in 0s.',
  ])
})

const retriedResponse = (streamDeltas: boolean) => {
  const threadId = ThreadId.make('thread')
  const runId = RunId.make('run')
  const failed = ResponseId.make('failed')
  const retried = ResponseId.make('retried')
  const output: Array<readonly ['stdout' | 'stderr', string]> = []

  const render = makeTimeline(
    {
      text: (text) => output.push(['stdout', text]),
      line: (line) => output.push(['stderr', line]),
    },
    () => 0,
    { streamDeltas },
  )

  render({ _tag: 'TextDelta', threadId, runId, responseId: failed, text: 'Committed.\n' })

  render({
    _tag: 'EventAppended',
    threadId,
    event: {
      _tag: 'ItemCompleted',
      sequence: 1,
      recordedAt: null,
      runId,
      responseId: failed,
      item: { _tag: 'AssistantText', text: 'Committed.\n' },
    },
  })

  render({ _tag: 'TextDelta', threadId, runId, responseId: failed, text: 'A database is' })

  render({
    _tag: 'EventAppended',
    threadId,
    event: {
      _tag: 'ResponseRetryScheduled',
      sequence: 2,
      recordedAt: null,
      runId,
      responseId: failed,
      reason: 'TransportFailed',
      attempt: 1,
      retryAt: 2000,
    },
  })

  render({ _tag: 'TextDelta', threadId, runId, responseId: retried, text: 'A write-ahead log' })

  render({ _tag: 'TextDelta', threadId, runId, responseId: retried, text: ' keeps it.\n' })

  render({
    _tag: 'EventAppended',
    threadId,
    event: {
      _tag: 'ItemCompleted',
      sequence: 3,
      recordedAt: null,
      runId,
      responseId: retried,
      item: { _tag: 'AssistantText', text: 'A write-ahead log keeps it.\n' },
    },
  })

  return output
}

test('writes only committed text when deltas are not streamed', () => {
  expect(retriedResponse(false)).toEqual([
    ['stdout', 'Committed.\n'],
    ['stderr', 'Model request failed (TransportFailed). Retry 1 in 2s.'],
    ['stdout', 'A write-ahead log keeps it.\n'],
  ])
})

test('states no discard when a retry follows the commit of all streamed text', () => {
  const threadId = ThreadId.make('thread')
  const runId = RunId.make('run')
  const responseId = ResponseId.make('failed')
  const output: Array<readonly ['stdout' | 'stderr', string]> = []

  const render = makeTimeline(
    {
      text: (text) => output.push(['stdout', text]),
      line: (line) => output.push(['stderr', line]),
    },
    () => 0,
    { streamDeltas: true },
  )

  render({ _tag: 'TextDelta', threadId, runId, responseId, text: 'Committed.\n' })

  render({
    _tag: 'EventAppended',
    threadId,
    event: {
      _tag: 'ItemCompleted',
      sequence: 1,
      recordedAt: null,
      runId,
      responseId,
      item: { _tag: 'AssistantText', text: 'Committed.\n' },
    },
  })

  render({
    _tag: 'EventAppended',
    threadId,
    event: {
      _tag: 'ResponseRetryScheduled',
      sequence: 2,
      recordedAt: null,
      runId,
      responseId,
      reason: 'TransportFailed',
      attempt: 1,
      retryAt: 2000,
    },
  })

  expect(output).toEqual([
    ['stdout', 'Committed.\n'],
    ['stderr', 'Model request failed (TransportFailed). Retry 1 in 2s.'],
  ])
})

test('marks the streamed text of a response discarded for a retry', () => {
  expect(retriedResponse(true)).toEqual([
    ['stdout', 'Committed.\n'],
    ['stdout', 'A database is'],
    ['stderr', 'Discarded the uncommitted text above. The retry writes a new response.'],
    ['stderr', 'Model request failed (TransportFailed). Retry 1 in 2s.'],
    ['stdout', 'A write-ahead log'],
    ['stdout', ' keeps it.\n'],
  ])
})

const project = await mkdtemp(join(tmpdir(), 'harness-runtime-'))

const scenario = async () => {
  await writeFile(join(project, 'marker.txt'), 'marker from the project\n')

  const usage = { input: 11, output: 7, cacheRead: 5, cacheWrite: 3 }

  const provider = scriptedProvider([
    () =>
      Stream.make(
        { _tag: 'TextDelta', text: 'Reading the marker.' },
        assistantText('Reading the marker.'),
        toolCall('read', 'read-marker', { path: 'marker.txt' }),
        { ...responseEnded('ToolUse'), usage },
      ),
    () => Stream.make(assistantText('Found the marker.'), { ...responseEnded(), usage }),
  ])

  const database = join(project, 'threads.sqlite')

  const runtime = harnessRuntimeLayer(database, project, {
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    systemPrompt: 'Read the marker.',
    toolMode: 'direct',
  }).pipe(Layer.provide([provider.layer, workToolServices(database)]))

  return Effect.runPromise(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const observation = yield* RunObservation
      const queued = yield* observation.subscribe
      const id = ThreadId.make('read-marker')

      yield* loop.submit(id, 'Read marker.txt', 'Interrupt')

      yield* loop.run(id)

      const output = yield* PubSub.takeAll(queued)

      const events = output.flatMap((entry) =>
        entry._tag === 'EventAppended' ? [entry.event] : [],
      )

      return { output, events, usage: yield* observation.usage }
    }).pipe(Effect.provide(runtime), Effect.scoped),
  )
}

let observed: Awaited<ReturnType<typeof scenario>>

beforeAll(async () => {
  observed = await scenario()
})

afterAll(() => rm(project, { recursive: true, force: true }))

test('runs a work tool in the project and exposes committed events and usage', () => {
  expect(observed.events).toContainEqual(
    expect.objectContaining({
      _tag: 'ToolCallFinished',
      toolCallId: 'read-marker',
      outcome: { _tag: 'Completed', content: 'marker from the project\n' },
    }),
  )

  expect(observed.events.at(-1)?._tag).toBe('RunEnded')

  expect(observed.usage).toEqual({
    responses: 2,
    input: 22,
    output: 14,
    cacheRead: 10,
    cacheWrite: 6,
  })
})

test('prints committed assistant text only when no delta was printed for its response', () => {
  const printed: Array<string> = []

  const write = (text: string) => {
    printed.push(text)
  }

  observed.output.forEach(
    makeTimeline({ text: write, line: write }, () => 0, { streamDeltas: true }),
  )

  expect(printed).toEqual([
    'Input accepted.',
    'Reading the marker.',
    'Call read (read-marker): {"path":"marker.txt"}',
    'Result (read-marker) Completed: marker from the project',
    'Found the marker.',
  ])
})

test('does not attribute text from an ended response to a later cancellation', () => {
  const threadId = ThreadId.make('thread')
  const runId = RunId.make('run')
  const responseId = ResponseId.make('ended')
  const output: Array<readonly ['stdout' | 'stderr', string]> = []

  const render = makeTimeline(
    {
      text: (text) => output.push(['stdout', text]),
      line: (line) => output.push(['stderr', line]),
    },
    () => 0,
    { streamDeltas: true },
  )

  render({ _tag: 'TextDelta', threadId, runId, responseId, text: 'Truncated fragment' })

  render({
    _tag: 'EventAppended',
    threadId,
    event: {
      _tag: 'ResponseEnded',
      sequence: 1,
      recordedAt: null,
      runId,
      responseId,
      model: 'gpt-5.5',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 0,
    },
  })

  render({
    _tag: 'EventAppended',
    threadId,
    event: {
      _tag: 'ItemCompleted',
      sequence: 2,
      recordedAt: null,
      runId,
      responseId: ResponseId.make('continued'),
      item: { _tag: 'AssistantText', text: 'Saved answer.' },
    },
  })

  render({
    _tag: 'EventAppended',
    threadId,
    event: { _tag: 'RunCancelled', sequence: 3, recordedAt: null, runId },
  })

  expect(output).toEqual([
    ['stdout', 'Truncated fragment'],
    ['stdout', 'Saved answer.'],
    ['stderr', 'Run cancelled.'],
  ])
})

test('marks streamed text discarded and ignores late deltas for the cancelled run', () => {
  const threadId = ThreadId.make('thread')
  const runId = RunId.make('run')
  const responseId = ResponseId.make('response')
  const output: Array<readonly ['stdout' | 'stderr', string]> = []

  const render = makeTimeline(
    {
      text: (text) => output.push(['stdout', text]),
      line: (line) => output.push(['stderr', line]),
    },
    () => 0,
    { streamDeltas: true },
  )

  render({ _tag: 'TextDelta', threadId, runId, responseId, text: 'A database is' })

  render({
    _tag: 'EventAppended',
    threadId,
    event: { _tag: 'RunCancelled', sequence: 1, recordedAt: null, runId },
  })

  render({ _tag: 'TextDelta', threadId, runId, responseId, text: ' still streaming' })

  expect(output).toEqual([
    ['stdout', 'A database is'],
    ['stderr', 'Discarded the uncommitted text above.'],
    ['stderr', 'Run cancelled.'],
  ])
})
