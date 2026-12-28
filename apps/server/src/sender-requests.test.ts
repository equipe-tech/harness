import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { sequenced } from '../../../packages/agent-loop/src/thread-events.test-utils.ts'
import { unsettledRequests } from './sender-requests.ts'

const runId = RunId.make('sender')

const sent = (id: string, notify = true): ThreadEventData => ({
  _tag: 'ThreadRequested',
  runId,
  toolCallId: ToolCallId.make('send-' + id),
  target: ThreadId.make('recipient'),
  request: InputId.make(id),
  text: id,
  notify,
})

const closed = (id: string): ThreadEventData => ({
  _tag: 'ThreadRequestClosed',
  request: InputId.make(id),
  status: 'completed',
})

const wait = (request: string): ReadonlyArray<ThreadEventData> => {
  const toolCallId = ToolCallId.make('wait-' + request)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('batch'),
      item: { _tag: 'ToolCall', name: 'wait_thread', arguments: { request }, toolCallId },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
  ]
}

test('recovery keeps only open requests, parked waits and awaited outcomes of a sender', () => {
  const events = sequenced([
    sent('open', false),
    sent('silent', false),
    sent('waiting', false),
    sent('consumed'),
    sent('notify'),
    ...wait('waiting'),
    ...wait('consumed'),
    closed('consumed'),
    closed('waiting'),
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: ToolCallId.make('wait-consumed'),
      outcome: { _tag: 'Completed', content: '{"request":"consumed","status":"completed"}' },
    },
    closed('silent'),
    { _tag: 'ThreadRequestClosed', request: InputId.make('notify'), status: 'unavailable' },
    closed('notify'),
  ])

  expect(unsettledRequests(events, new Set([InputId.make('notify')]))).toMatchObject([
    { intent: { request: 'open' }, outcome: undefined },
    { intent: { request: 'waiting' }, outcome: { status: 'completed' } },
    { intent: { request: 'notify' }, outcome: { status: 'unavailable' } },
  ])
})
