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
  )

  render({ _tag: 'TextDelta', threadId, responseId, text: 'Status: ' })

  render({ _tag: 'TextDelta', threadId, responseId, text: 'ready.\n' })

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
