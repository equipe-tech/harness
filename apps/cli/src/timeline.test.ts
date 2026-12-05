import { expect, test } from 'bun:test'

import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'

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

test('does not repeat or discard streamed text when items commit out of order', () => {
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

  render({ _tag: 'TextDelta', threadId, runId, responseId, itemIndex: 0, text: 'First.\n' })

  render({ _tag: 'TextDelta', threadId, runId, responseId, itemIndex: 1, text: 'Second.\n' })

  for (const [sequence, itemIndex, text] of [
    [1, 1, 'Second.\n'],
    [2, 0, 'First.\n'],
  ] as const) {
    render({
      _tag: 'EventAppended',
      threadId,
      event: {
        _tag: 'ItemCompleted',
        sequence,
        runId,
        responseId,
        itemIndex,
        item: { _tag: 'AssistantText', text },
      },
    })
  }

  render({
    _tag: 'EventAppended',
    threadId,
    event: { _tag: 'RunCancelled', sequence: 3, runId },
  })

  expect(output).toEqual([
    ['stdout', 'First.\n'],
    ['stdout', 'Second.\n'],
    ['stderr', 'Run cancelled.'],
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
      runId,
      responseId: ResponseId.make('continued'),
      item: { _tag: 'AssistantText', text: 'Saved answer.' },
    },
  })

  render({
    _tag: 'EventAppended',
    threadId,
    event: { _tag: 'RunCancelled', sequence: 3, runId },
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
    event: { _tag: 'RunCancelled', sequence: 1, runId },
  })

  render({ _tag: 'TextDelta', threadId, runId, responseId, text: ' still streaming' })

  expect(output).toEqual([
    ['stdout', 'A database is'],
    ['stderr', 'Discarded the uncommitted text above.'],
    ['stderr', 'Run cancelled.'],
  ])
})
