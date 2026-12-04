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
