import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'

import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext, recoveryEvents } from './thread-projections.ts'

test('an interrupted start reports all saved peer IDs without claiming that they started', () => {
  const runId = RunId.make('sender')
  const toolCallId = ToolCallId.make('batch')

  const request = (name: string) =>
    ({
      _tag: 'ThreadRequested',
      runId,
      toolCallId,
      target: ThreadId.make(name),
      request: InputId.make('invitation:' + name),
      text: 'Not part of the receipt',
      notify: false,
      invitation: ObjectiveId.make('goal'),
    }) as const

  const events = sequenced([
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('planning'),
      item: { _tag: 'ToolCall', name: 'start_peers', toolCallId, arguments: {} },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    request('build'),
    request('review'),
  ])

  const recovered = sequenced([...events, ...recoveryEvents(events)])

  expect(contextMessages(modelContext(recovered)).slice(-2)).toMatchObject([
    { _tag: 'ToolResult', toolCallId, outcome: { _tag: 'InterruptedByRestart' } },
    {
      _tag: 'RunNote',
      text: 'Recorded request "invitation:build" for thread "build".\nRecorded request "invitation:review" for thread "review".',
    },
  ])
})
