import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { followHistory } from './history-lineage.ts'
import { compileSummary } from './history-summary.ts'
import { threadWaitReady } from './thread-coordination.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext, recoveryEvents } from './thread-projections.ts'
import { requestOutcome, requestWaited } from './thread-requests.ts'
import type { ThreadRequest } from './thread-requests.ts'

const request = InputId.make('check-client')
const targetRun = RunId.make('client-review')
const otherRun = RunId.make('unrelated')
const responseId = ResponseId.make('answer')
const toolCallId = ToolCallId.make('ask')

const sent: ThreadRequest = {
  _tag: 'ThreadRequested',
  sequence: 1,
  recordedAt: null,
  request,
  runId: RunId.make('sender'),
  toolCallId: ToolCallId.make('send'),
  target: ThreadId.make('client'),
  text: 'Check compatibility.',
  notify: true,
}

const accepted = { _tag: 'InputAccepted', runId: targetRun, inputId: request } as const
const ended = { _tag: 'RunEnded', runId: targetRun } as const
const closed = { _tag: 'ThreadRequestClosed', request, targetRun } as const

const text = (value: string, runId = targetRun, response = responseId): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: response,
  item: { _tag: 'AssistantText', text: value },
})

const collect = (...events: ReadonlyArray<ThreadEventData>) =>
  requestOutcome(sent, sequenced(events), true)

test('binds only the accepted request and returns the granted final response, not later work', () => {
  const history = sequenced([
    accepted,
    text('Checking.', targetRun, ResponseId.make('progress')),
    text('Compatible.'),
    text('Private answer', otherRun),
    text('Two tests passed.'),
    ended,
    text('Later continuation'),
    { _tag: 'RunCancelled', runId: targetRun },
  ])

  expect(requestOutcome(sent, history, true)).toEqual({
    ...closed,
    status: 'completed',
    answer: 'Compatible.\n\nTwo tests passed.',
  })

  expect(requestOutcome(sent, history, false)).toEqual({ ...closed, status: 'completed' })
})

test('bounds final text and does not fall back to progress when the final response is empty', () => {
  const long = collect(accepted, text('a'.repeat(20_000)), ended)

  expect(typeof long === 'object' && long.answer?.length).toBe(8000)

  const empty = collect(
    accepted,
    text('Partial progress', targetRun, ResponseId.make('earlier')),
    {
      _tag: 'ResponseEnded',
      runId: targetRun,
      responseId,
      model: 'test',
      decision: 'End',
      usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 10,
    },
    ended,
  )

  expect(empty).toEqual({ ...closed, status: 'completed' })
})

test('distinguishes an unanswered question from a human takeover without forwarding either text', () => {
  const asked: ThreadEventData = {
    _tag: 'QuestionAsked',
    runId: targetRun,
    toolCallId,
    questions: [{ question: 'Private question?', field: 'ShortText', options: [] }],
  }

  expect(collect(accepted, asked)).toBe('waiting')

  const answered = collect(
    accepted,
    asked,
    {
      _tag: 'QuestionAnswered',
      runId: targetRun,
      toolCallId,
      inputId: InputId.make('human'),
      text: 'Secret',
    },
    text('Private response'),
    ended,
  )

  expect(answered).toEqual({ ...closed, status: 'taken_over' })
})

test('never returns text from a run shared with another input, in either admission order', () => {
  const human = { ...accepted, inputId: InputId.make('interrupt') }
  const takeover = { ...closed, status: 'taken_over' } as const

  expect(collect(accepted, human, text('Private'), ended)).toEqual(takeover)
  expect(collect(human, accepted, text('Private'), ended)).toEqual(takeover)
})

test('keeps unrelated stops pending and closes a withdrawal without a run', () => {
  const unrelated = { _tag: 'RunEnded', runId: otherRun } as const

  expect(collect(unrelated)).toBe('pending')
  expect(collect(accepted, unrelated)).toBe('pending')

  expect(collect({ _tag: 'InputWithdrawn', inputId: request })).toEqual({
    _tag: 'ThreadRequestClosed',
    request,
    status: 'cancelled',
  })
})

test('the first pause, cancellation or failure prevents any later answer from replacing it', () => {
  const failure = { reason: 'ProviderFailed', message: 'private failure' } as const

  const stopped = (event: ThreadEventData) =>
    collect(accepted, text('partial'), event, text('later answer'), ended)

  expect(stopped({ _tag: 'RunPaused', runId: targetRun, ...failure })).toEqual({
    ...closed,
    status: 'paused',
  })

  expect(stopped({ _tag: 'RunCancelled', runId: targetRun })).toEqual({
    ...closed,
    status: 'cancelled',
  })

  expect(stopped({ ...ended, failure })).toEqual({ ...closed, status: 'failed' })
})

const wait: ThreadEventData = {
  _tag: 'ItemCompleted',
  runId: sent.runId,
  responseId,
  item: { _tag: 'ToolCall', name: 'wait_thread', arguments: { request }, toolCallId },
}

const finished = {
  _tag: 'ToolCallFinished',
  runId: sent.runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: '{"request":"check-client","status":"completed"}' },
} as const

const started = { _tag: 'ToolCallStarted', runId: sent.runId, toolCallId } as const

const waited = (...events: ReadonlyArray<ThreadEventData>) =>
  requestWaited(sequenced([wait, ...events]), request)

test('only a terminal direct wait result for the same request, run and call consumes delivery', () => {
  expect(
    waited({ ...finished, outcome: { _tag: 'Completed', content: '{"status":"waiting"}' } }),
  ).toBe(false)

  expect(waited({ ...finished, outcome: { _tag: 'Cancelled' } })).toBe(false)
  expect(waited({ ...finished, runId: otherRun })).toBe(false)
  expect(waited({ ...finished, toolCallId: ToolCallId.make('other') })).toBe(false)
  expect(waited({ ...finished, nested: { cellId: CellId.make('cell'), line: 1 } })).toBe(false)
  expect(requestWaited(sequenced([wait, finished]), InputId.make('different'))).toBe(false)
  expect(waited(finished)).toBe(true)
})

test('a late wait can resume its own batch but not an incomplete or cancelled batch', () => {
  const { runId } = sent
  const sibling = ToolCallId.make('sibling')
  const next = ResponseId.make('next')

  const second = {
    ...wait,
    item: { ...wait.item, toolCallId: sibling, arguments: { request: 'docs' } },
  }

  const open = { ...started, toolCallId: sibling }
  const partial = [wait, second, started, open, finished]

  expect(threadWaitReady(sequenced(partial), runId)).toBe(false)

  expect(
    threadWaitReady(
      sequenced([...partial, { ...finished, toolCallId: sibling, outcome: { _tag: 'Cancelled' } }]),
      runId,
    ),
  ).toBe(false)

  const separate = sequenced([wait, started, { ...second, responseId: next }, open, finished])

  expect(threadWaitReady(separate, runId)).toBe(true)
  expect(threadWaitReady(separate, otherRun)).toBe(false)
})

test('only a started direct wait can wake an open run for an unseen result', () => {
  const { runId } = sent

  const ready = (...tail: ReadonlyArray<ThreadEventData>) =>
    threadWaitReady(sequenced([wait, started, ...tail]), runId)

  expect(threadWaitReady(sequenced([wait, finished]), runId)).toBe(false)
  expect(ready({ ...finished, nested: { cellId: CellId.make('cell'), line: 1 } })).toBe(false)
  expect(ready({ ...finished, outcome: { _tag: 'Cancelled' } })).toBe(false)
  expect(ready({ ...finished, outcome: { _tag: 'Failed', message: 'Unavailable.' } })).toBe(true)
  expect(ready(finished, { _tag: 'RunCancelled', runId })).toBe(false)
  expect(ready(finished, { _tag: 'RunEnded', runId })).toBe(false)
})

test('holds a compacted wait through its first real reply and retires its temporary result and notice', () => {
  const { runId } = sent
  const later = ResponseId.make('later')

  const response = {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 10,
  } as const

  const events = sequenced([
    { _tag: 'InputAccepted', runId, inputId: InputId.make('start') },
    wait,
    { ...response, decision: 'Continue' },
    started,
    text('Checking.', runId, later),
    { ...response, responseId: later, decision: 'End' },
    {
      _tag: 'HistoryCompacted',
      runId,
      firstKept: 5,
      summary: 'Earlier work.',
      reason: 'Trigger',
      excerpts: [],
      dropped: 0,
    },
    finished,
    text('Done.', runId, ResponseId.make('done')),
  ])

  const pending = events.slice(0, -2)
  const replied = events.slice(0, -1)

  followHistory(undefined, pending)

  expect(modelContext(pending).held).toMatchObject([
    {
      response: { responseId },
      results: [{ toolCallId, outcome: { content: expect.stringContaining('pending') } }],
    },
  ])

  expect(requestWaited(pending, request)).toBe(false)

  followHistory(pending, replied)

  expect(threadWaitReady(replied, runId)).toBe(true)

  expect(contextMessages(modelContext(replied))).toMatchObject([
    { _tag: 'RunNote', text: 'Earlier work.' },
    { _tag: 'ModelResponse', responseId },
    { _tag: 'ToolResult', toolCallId, outcome: finished.outcome },
    { _tag: 'ModelResponse', responseId: later },
    { _tag: 'RunNote', text: expect.stringContaining('returned') },
  ])

  followHistory(replied, events)

  expect(threadWaitReady(events, runId)).toBe(false)

  expect(contextMessages(modelContext(events))).toMatchObject([
    { _tag: 'RunNote', text: 'Earlier work.' },
    { _tag: 'ModelResponse', responseId: later },
    { _tag: 'ModelResponse', responseId: 'done' },
  ])
})

test('compacts a committed outgoing request to its receipt, not its instructions or a completion claim', () => {
  const { summary } = compileSummary({
    events: [sent],
    from: 1,
    until: 2,
    stored: { excerpts: [], dropped: 0 },
    budget: 1000,
    fileOperations: () => [],
  })

  expect(summary).toContain('Recorded request "check-client" for thread "client".')
  expect(summary).not.toContain('Check compatibility.')
})

test('a restart reports a committed request ID without inventing a successful tool result', () => {
  const { runId, toolCallId: call } = sent

  const history = sequenced([
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: {
        _tag: 'ToolCall',
        name: 'message_thread',
        toolCallId: call,
        arguments: { thread: 'client', text: 'Check compatibility.' },
      },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId: call },
    sent,
  ])

  const recovered = sequenced([...history, ...recoveryEvents(history)])

  expect(contextMessages(modelContext(recovered)).slice(-2)).toMatchObject([
    { _tag: 'ToolResult', toolCallId: 'send', outcome: { _tag: 'InterruptedByRestart' } },
    { _tag: 'RunNote', text: 'Recorded request "check-client" for thread "client".' },
  ])
})
