import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

import { appendHistory, followHistory, historyPrefix } from './history-lineage.ts'
import { windowStart } from './history-scan.ts'
import { sequenced } from './thread-events.test-utils.ts'
import {
  contextMessages,
  modelContext,
  openCommandSessions,
  pendingInput,
  recoveryEvents,
  requiredAccount,
  submittedInput,
  withAcceptedInput,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'
import { delegatedWorkers } from './thread-status.ts'

const runId = RunId.make('run')
const inputId = InputId.make('queued')

const queued = (account: string): ThreadEventData => ({
  _tag: 'InputQueued',
  inputId,
  text: 'Start',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
  account,
})

const held = (data: ReadonlyArray<ThreadEventData>) => {
  const events = sequenced(data)

  followHistory(undefined, events)

  return events
}

const accountOf = ({ account }: PendingInput) => account

const trackEventReads = (events: ReadonlyArray<ThreadEvent>) => {
  const reads: Array<number> = []

  for (const [index, event] of events.entries()) {
    Object.defineProperty(events, index, {
      get() {
        reads.push(index)

        return event
      },
    })
  }

  return reads
}

test('a request between two appended events sees only the input queued at that point', () => {
  const events = sequenced([
    queued('first'),
    { _tag: 'InputAccepted', runId, inputId },
    { _tag: 'RunEnded', runId },
    queued('second'),
    { _tag: 'InputAccepted', runId, inputId },
  ])

  const first = events.slice(0, 1)

  followHistory(undefined, first)

  const ended = appendHistory(first, events.slice(1, 3))
  const current = appendHistory(ended, events.slice(3))

  const queuedPrefix = historyPrefix(current, 1)
  const endedPrefix = historyPrefix(current, 3)

  expect(queuedPrefix).toBe(first)
  expect(endedPrefix).toBe(ended)
  expect(pendingInput(queuedPrefix).map(accountOf)).toEqual(['first'])
  expect(pendingInput(endedPrefix)).toEqual([])
  expect(pendingInput(historyPrefix(current, 4)).map(accountOf)).toEqual(['second'])
  expect(pendingInput(current)).toEqual([])
})

test('a reused command session keeps its owner and opening order on each branch', () => {
  const retry = RunId.make('retry')

  const events = sequenced([
    { _tag: 'CommandSessionOpened', runId, sessionId: 8 },
    { _tag: 'CommandSessionOpened', runId, sessionId: 2 },
    { _tag: 'CommandSessionClosed', runId, sessionId: 8, reason: 'Lost' },
    { _tag: 'CommandSessionOpened', runId: retry, sessionId: 8 },
    { _tag: 'CommandSessionClosed', runId, sessionId: 2, reason: 'Exited' },
  ])

  expect([...openCommandSessions(events)]).toEqual([[8, retry]])

  const parent = events.slice(0, 2)

  followHistory(undefined, parent)

  const closed = appendHistory(parent, events.slice(2, 3))
  const reopened = appendHistory(closed, events.slice(3, 4))
  const replaced = appendHistory(parent, events.slice(3, 4))

  openCommandSessions(reopened).clear()

  const reads = trackEventReads(reopened)

  expect([...openCommandSessions(parent)]).toEqual([
    [8, runId],
    [2, runId],
  ])

  expect([...openCommandSessions(closed)]).toEqual([[2, runId]])

  expect([...openCommandSessions(reopened)]).toEqual([
    [2, runId],
    [8, retry],
  ])

  expect(reads).toEqual([])

  expect([...openCommandSessions(replaced)]).toEqual([
    [8, retry],
    [2, runId],
  ])

  expect([...openCommandSessions(appendHistory(reopened, events.slice(4)))]).toEqual([[8, retry]])
})

const endedAt = (sequence: number): ThreadEvent => ({
  _tag: 'RunEnded',
  runId,
  sequence,
  recordedAt: null,
})

test('the retained window starts at the first sequence at or beyond the cut', () => {
  const events = [2, 4, 12, 16, 20].map(endedAt)

  followHistory(undefined, events)

  expect(windowStart(events, 1)).toBe(0)
  expect(windowStart(events, 10)).toBe(2)
  expect(windowStart(events, 16)).toBe(3)
  expect(windowStart(events, 21)).toBe(5)
})

test('a gap in the array or a misplaced event breaks the contiguous tail', () => {
  const sparse = [4, 12, 16].map(endedAt)

  sparse[4] = endedAt(20)

  for (const events of [sparse, [4, 12, 16, 8, 20].map(endedAt)]) {
    followHistory(undefined, events)

    expect(windowStart(events, 10)).toBe(4)
  }
})

test('a stable response keeps its identity until a late tool result or item changes it', () => {
  const toolCallId = ToolCallId.make('read')
  const responseId = ResponseId.make('first')

  const history = sequenced([
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: { code: '1' } },
    },
    { _tag: 'RunEnded', runId },
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Completed', content: 'ok' } },
    { _tag: 'ItemCompleted', runId, responseId, item: { _tag: 'AssistantText', text: 'Done' } },
  ])

  const initial = history.slice(0, 1)
  const ended = history.slice(0, 2)
  const delivered = history.slice(0, 3)

  followHistory(undefined, initial)

  const before = modelContext(initial)

  followHistory(initial, ended)

  expect(modelContext(ended).tail[0]).toBe(before.tail[0])

  followHistory(ended, delivered)

  expect(contextMessages(modelContext(delivered))).toMatchObject([
    { _tag: 'ModelResponse', responseId },
    { _tag: 'ToolResult', toolCallId, outcome: { content: 'ok' } },
  ])

  followHistory(delivered, history)

  expect(contextMessages(modelContext(history))).toMatchObject([
    { _tag: 'ModelResponse', items: [{ toolCallId }, { text: 'Done' }] },
    { _tag: 'ToolResult', toolCallId, outcome: { content: 'ok' } },
  ])

  expect(contextMessages(before)).toMatchObject([{ items: [{ toolCallId }] }])
})

const reply = (id: string, text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make(id),
  item: { _tag: 'AssistantText', text },
})

test('two continuations of the same history keep their own messages at the same sequence', () => {
  const initial = held([queued('first')])

  const branch = (text: string) => {
    const next = [...initial, { ...reply('reply', text), sequence: 2, recordedAt: null }]

    followHistory(initial, next)

    return next
  }

  const first = branch('One')
  const before = modelContext(first)
  const ended = [...first, { _tag: 'RunEnded', runId, sequence: 3, recordedAt: null } as const]

  followHistory(first, ended)

  const after = modelContext(ended)

  expect(after.tail[0]).toBe(before.tail[0])
  expect(contextMessages(after)).toMatchObject([{ items: [{ text: 'One' }] }])
  expect(contextMessages(modelContext(branch('Two')))).toMatchObject([{ items: [{ text: 'Two' }] }])
})

test('a planned acceptance leaves the input queued in the saved history', () => {
  const saved = held([queued('first')])
  const planned = withAcceptedInput(saved, pendingInput(saved), runId)

  expect(pendingInput(planned)).toEqual([])
  expect(pendingInput(saved).map(accountOf)).toEqual(['first'])
})

test('a committed response reuses earlier entries without replaying a planned acceptance', () => {
  const committed = sequenced([
    reply('first', 'Earlier'),
    queued('first'),
    reply('second', 'Committed'),
  ])

  const saved = committed.slice(0, 2)

  followHistory(undefined, saved)

  const planned = modelContext(withAcceptedInput(saved, pendingInput(saved), runId))

  expect(contextMessages(planned)).toMatchObject([
    { items: [{ text: 'Earlier' }] },
    { _tag: 'UserMessage', text: 'Start' },
  ])

  followHistory(saved, committed)

  const current = modelContext(committed)

  expect(current.tail[0]).toBe(planned.tail[0])

  expect(contextMessages(current)).toEqual([
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('first'),
      items: [{ _tag: 'AssistantText', text: 'Earlier' }],
    },
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('second'),
      items: [{ _tag: 'AssistantText', text: 'Committed' }],
    },
  ])
})

test('a shared last event cannot import pending input from a different prefix', () => {
  const original = held([queued('first'), { _tag: 'RunEnded', runId }])
  const alternate = [...sequenced([queued('second')]), ...original.slice(1)]

  expect(pendingInput(alternate).map(accountOf)).toEqual(['second'])
  expect(pendingInput(original).map(accountOf)).toEqual(['first'])
})

test('requeuing the same input preserves the account of its original submission', () => {
  const events = held([
    queued('first'),
    { _tag: 'InputWithdrawn', inputId },
    queued('second'),
    { _tag: 'InputAccepted', runId, inputId },
  ])

  expect(requiredAccount(events, runId)).toBe('first')
  expect(submittedInput(events, inputId)).toMatchObject({ _tag: 'InputQueued', account: 'first' })
})

test('a retry finds the first answer only on the branch where the user submitted it', () => {
  const events = sequenced([
    { _tag: 'RunEnded', runId: RunId.make('previous') },
    {
      _tag: 'QuestionAnswered',
      runId,
      inputId,
      toolCallId: ToolCallId.make('question'),
      text: 'Proceed',
    },
    queued('later'),
  ])

  const earlier = events.slice(0, 1)

  followHistory(undefined, earlier)

  const answered = appendHistory(earlier, events.slice(1))
  const other = appendHistory(earlier, events.slice(2))
  const reads = trackEventReads(answered)

  expect(submittedInput(answered, inputId)).toMatchObject({
    _tag: 'QuestionAnswered',
    text: 'Proceed',
  })

  expect(submittedInput(earlier, inputId)).toBeUndefined()
  expect(submittedInput(other, inputId)).toMatchObject({ _tag: 'InputQueued', account: 'later' })
  expect(submittedInput(answered, inputId)?.text).toBe('Proceed')
  expect(reads).toEqual([])
})

test('delegated workers retain their first appearance after closing and delegating again', () => {
  const toolCallId = ToolCallId.make('review')

  const review = {
    _tag: 'TaskDelegated',
    runId,
    toolCallId,
    worker: ThreadId.make('reviewer'),
    task: 'Review the patch',
  } as const

  const events = sequenced([
    { _tag: 'InputAccepted', runId, inputId },
    review,
    { _tag: 'TaskFinished', runId, toolCallId },
    { ...review, toolCallId: ToolCallId.make('test'), worker: ThreadId.make('tester') },
    { ...review, toolCallId: ToolCallId.make('second-review') },
  ])

  const started = events.slice(0, 1)

  followHistory(undefined, started)

  const closed = appendHistory(started, events.slice(1, 3))
  const current = appendHistory(closed, events.slice(3))
  const reads = trackEventReads(started)

  expect(delegatedWorkers(started)).toEqual([])
  expect(reads).toEqual([])
  expect(delegatedWorkers(closed)).toEqual([ThreadId.make('reviewer')])
  expect(delegatedWorkers(current)).toEqual([ThreadId.make('reviewer'), ThreadId.make('tester')])
})

test('a tool item arriving after run end still receives a recovery result', () => {
  const toolCallId = ToolCallId.make('late')

  const events = held([
    { _tag: 'RunEnded', runId },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response'),
      item: { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: { code: '1' } },
    },
  ])

  expect(recoveryEvents(events)).toEqual([
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'NotRunAfterRestart' } },
  ])
})

test('reopening a nested call preserves its original recovery order', () => {
  const first = ToolCallId.make('first')
  const second = ToolCallId.make('second')
  const cellId = CellId.make('cell')

  const start = (toolCallId: ToolCallId): ThreadEventData => ({
    _tag: 'ToolCallStarted',
    runId,
    toolCallId,
    nested: { cellId, line: 1, name: 'read', arguments: { path: 'file' } },
  })

  const events = held([
    start(first),
    start(second),
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: first,
      nested: { cellId, line: 1 },
      outcome: { _tag: 'Completed', content: 'done' },
    },
    start(first),
  ])

  expect(recoveryEvents(events).map(({ toolCallId }) => toolCallId)).toEqual([first, second])
})
