import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AgentLoop } from '@harness/agent-loop/agent-loop'
import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { RunObserver } from '@harness/thread-runtime/run-observation'
import type { RunOutput } from '@harness/thread-runtime/run-observation'
import { harnessRuntimeLayer, workToolServices } from '@harness/thread-runtime/thread-runtime'
import { Effect, Layer, Stream } from 'effect'

import {
  assistantText,
  responseEnded,
  scriptedProvider,
  toolCall,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeTimeline } from './timeline.ts'

test('prints an unstreamed item even when it repeats the streamed text', () => {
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

  render({ _tag: 'TextDelta', runId, responseId, text: 'Status: ' })

  render({ _tag: 'TextDelta', runId, responseId, text: 'ready.\n' })

  for (const sequence of [1, 2]) {
    render({
      _tag: 'EventAppended',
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

const recordTimeline = (streamDeltas: boolean) => {
  const output: Array<readonly ['stdout' | 'stderr', string]> = []

  const render = makeTimeline(
    {
      text: (text) => output.push(['stdout', text]),
      line: (line) => output.push(['stderr', line]),
    },
    () => 0,
    { streamDeltas },
  )

  let sequence = 0

  const append = (event: ThreadEventData) =>
    render({ _tag: 'EventAppended', event: { ...event, sequence: ++sequence, recordedAt: null } })

  return { render, append, output }
}

const retriedResponse = (streamDeltas: boolean) => {
  const runId = RunId.make('run')
  const failed = ResponseId.make('failed')
  const retried = ResponseId.make('retried')
  const { render, append, output } = recordTimeline(streamDeltas)

  render({ _tag: 'TextDelta', runId, responseId: failed, text: 'Committed.\n' })

  append({
    _tag: 'ItemCompleted',
    runId,
    responseId: failed,
    item: { _tag: 'AssistantText', text: 'Committed.\n' },
  })

  render({ _tag: 'TextDelta', runId, responseId: failed, text: 'A database is' })

  append({
    _tag: 'ResponseRetryScheduled',
    runId,
    responseId: failed,
    reason: 'TransportFailed',
    attempt: 1,
    retryAt: 2000,
  })

  render({ _tag: 'TextDelta', runId, responseId: retried, text: 'A write-ahead log' })

  render({ _tag: 'TextDelta', runId, responseId: failed, text: 'late' })

  render({ _tag: 'TextDelta', runId, responseId: retried, text: ' keeps it.\n' })

  append({
    _tag: 'ItemCompleted',
    runId,
    responseId: retried,
    item: { _tag: 'AssistantText', text: 'A write-ahead log keeps it.\n' },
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

  render({ _tag: 'TextDelta', runId, responseId, text: 'Committed.\n' })

  render({
    _tag: 'EventAppended',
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

const interrupted = {
  _tag: 'TextDelta',
  runId: RunId.make('active'),
  responseId: ResponseId.make('interrupted'),
  text: 'Partial',
} as const

const replacement = { ...interrupted, responseId: ResponseId.make('next'), text: 'Revised.' }

const feedback = {
  _tag: 'InputQueued',
  inputId: InputId.make('feedback'),
  delivery: 'Interrupt',
  text: 'Revise this.',
  attachments: [],
  mentions: [],
} as const

const steer = { ...feedback, steerRunId: interrupted.runId }

const accepted = {
  _tag: 'InputAccepted',
  inputId: feedback.inputId,
  runId: interrupted.runId,
} as const

test('discards a partial response on acceptance in the same run and ignores late deltas', () => {
  const { render, append, output } = recordTimeline(true)

  render(interrupted)

  append(accepted)

  render(replacement)

  render({ ...interrupted, text: 'late' })

  append({
    _tag: 'ItemCompleted',
    runId: replacement.runId,
    responseId: replacement.responseId,
    item: { _tag: 'AssistantText', text: replacement.text },
  })

  expect(output).toEqual([
    ['stdout', 'Partial'],
    ['stderr', 'Discarded the uncommitted text above.'],
    ['stderr', 'Input accepted.'],
    ['stdout', 'Revised.'],
  ])
})

test('discards at the targeted interrupt before acceptance and never revives the old response', () => {
  const { render, append, output } = recordTimeline(true)

  render(interrupted)

  append(steer)

  expect(output).toEqual([
    ['stdout', 'Partial'],
    ['stderr', 'Discarded the uncommitted text above.'],
  ])

  render({ ...interrupted, text: 'late' })

  append(accepted)

  render(replacement)

  render({ ...interrupted, text: 'still late' })

  expect(output.slice(2)).toEqual([
    ['stderr', 'Input accepted.'],
    ['stdout', 'Revised.'],
  ])
})

test('suppresses even the first delta if it arrives between the steer and its acceptance', () => {
  const { render, append, output } = recordTimeline(true)
  const withdrawn = InputId.make('withdrawn')

  append(steer)

  append({ ...steer, inputId: withdrawn })

  append({ _tag: 'InputWithdrawn', inputId: withdrawn })

  render(interrupted)

  append(accepted)

  render({ ...interrupted, text: 'late' })

  render(replacement)

  expect(output).toEqual([
    ['stderr', 'Input withdrawn.'],
    ['stderr', 'Input accepted.'],
    ['stdout', 'Revised.'],
  ])
})

test('keeps the draft for ordinary queues, follow-ups and input for a different run', () => {
  const { render, append, output } = recordTimeline(true)
  const other = RunId.make('other')

  render(interrupted)

  append({ ...feedback, inputId: InputId.make('ordinary') })

  append({ ...steer, inputId: InputId.make('follow-up'), delivery: 'FollowUp' })

  const otherInput = InputId.make('other-input')

  append({ ...feedback, inputId: otherInput, steerRunId: other })

  append({ ...accepted, inputId: otherInput, runId: other })

  render({ ...interrupted, text: ' answer.' })

  append({
    _tag: 'ItemCompleted',
    runId: interrupted.runId,
    responseId: interrupted.responseId,
    item: { _tag: 'AssistantText', text: 'Partial answer.' },
  })

  append(steer)

  expect(output).toEqual([
    ['stdout', 'Partial'],
    ['stderr', 'Input accepted.'],
    ['stdout', ' answer.'],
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
        toolCall('exec', 'read-marker', { code: 'text(await tools.read({ path: "marker.txt" }))' }),
        { ...responseEnded('ToolUse'), usage },
      ),
    () => Stream.make(assistantText('Found the marker.'), { ...responseEnded(), usage }),
  ])

  const database = join(project, 'threads.sqlite')

  const output: Array<RunOutput> = []

  const runtime = harnessRuntimeLayer(database, project, {
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
    systemPrompt: 'Read the marker.',
  }).pipe(
    Layer.provide([
      provider.layer,
      workToolServices(database),
      Layer.succeed(RunObserver, (entry) => {
        if (entry._tag !== 'InputHandoff') {
          output.push(entry)
        }
      }),
    ]),
  )

  return Effect.runPromise(
    Effect.gen(function* () {
      const loop = yield* AgentLoop
      const id = ThreadId.make('read-marker')

      yield* loop.submit(id, 'Read marker.txt', 'Interrupt')

      yield* loop.run(id)

      const events = output.flatMap((entry) =>
        entry._tag === 'EventAppended' ? [entry.event] : [],
      )

      return { output, events }
    }).pipe(Effect.provide(runtime), Effect.scoped),
  )
}

let observed: Awaited<ReturnType<typeof scenario>>

beforeAll(async () => {
  observed = await scenario()
})

afterAll(() => rm(project, { recursive: true, force: true }))

test('runs a work tool in the project and observes each committed event in order', () => {
  expect(observed.events).toContainEqual(
    expect.objectContaining({
      _tag: 'ToolCallFinished',
      nested: expect.objectContaining({ line: 1 }),
      outcome: { _tag: 'Completed', content: 'marker from the project\n' },
    }),
  )

  expect(observed.events).toContainEqual(
    expect.objectContaining({
      _tag: 'ToolCallFinished',
      toolCallId: 'read-marker',
      outcome: { _tag: 'Completed', content: 'Script completed.\nmarker from the project\n' },
    }),
  )

  expect(observed.events.at(-1)?._tag).toBe('RunEnded')

  expect(observed.events.map(({ sequence }) => sequence)).toEqual(
    observed.events.map((_, index) => index + 1),
  )
})

test('prints committed assistant text only when no delta was printed for its response', () => {
  const printed: Array<string> = []

  const write = (text: string) => {
    printed.push(text)
  }

  const render = makeTimeline({ text: write, line: write }, () => 0, { streamDeltas: true })

  for (const entry of observed.output) {
    if (entry._tag !== 'TextClosed') {
      render(entry)
    }
  }

  const cell = observed.events.find((event) => event._tag === 'CellStarted')?.cellId.slice(0, 8)

  const [nested] = observed.events.flatMap((event) =>
    event._tag === 'ToolCallStarted' && event.nested ? [event.toolCallId.slice(0, 12)] : [],
  )

  expect(printed).toEqual([
    'Input accepted.',
    'Reading the marker.',
    String.raw`Call exec (read-marker): {"code":"text(await tools.read({ path: \"marker.txt\" }))"}`,
    `Cell ${cell} started.`,
    `  Cell ${cell}, line 1: Call read (${nested}): {"path":"marker.txt"}`,
    `  Cell ${cell}, line 1: Result (${nested}) Completed: marker from the project`,
    `Cell ${cell} Completed.`,
    'Result (read-marker) Completed: Script completed. marker from the project',
    'Found the marker.',
  ])
})

test('does not attribute text from an ended response to a later cancellation', () => {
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

  render({ _tag: 'TextDelta', runId, responseId, text: 'Truncated fragment' })

  render({
    _tag: 'EventAppended',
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
    event: { _tag: 'RunCancelled', sequence: 3, recordedAt: null, runId },
  })

  expect(output).toEqual([
    ['stdout', 'Truncated fragment'],
    ['stdout', 'Saved answer.'],
    ['stderr', 'Run cancelled.'],
  ])
})

test('marks streamed text discarded and ignores late deltas for the cancelled run', () => {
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

  render({ _tag: 'TextDelta', runId, responseId, text: 'A database is' })

  render({
    _tag: 'EventAppended',
    event: { _tag: 'RunCancelled', sequence: 1, recordedAt: null, runId },
  })

  render({ _tag: 'TextDelta', runId, responseId, text: ' still streaming' })

  expect(output).toEqual([
    ['stdout', 'A database is'],
    ['stderr', 'Discarded the uncommitted text above.'],
    ['stderr', 'Run cancelled.'],
  ])
})

test('discards a cancelled draft without announcing a retry', () => {
  const { render, append, output } = recordTimeline(true)

  render(interrupted)

  append({
    _tag: 'ResponseInterrupted',
    runId: interrupted.runId,
    responseId: interrupted.responseId,
    reason: 'Cancellation',
  })

  append({ _tag: 'RunCancelled', runId: interrupted.runId })

  expect(output).toEqual([
    ['stdout', 'Partial'],
    ['stderr', 'Discarded the uncommitted text above.'],
    ['stderr', 'Run cancelled.'],
  ])
})
