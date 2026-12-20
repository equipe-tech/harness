import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'

import { followHistory } from './history-lineage.ts'
import { sequenced } from './thread-events.test-utils.ts'
import {
  contextMessages,
  modelContext,
  pendingInput,
  recoveryEvents,
  requiredAccount,
  withAcceptedInput,
} from './thread-projections.ts'
import type { PendingInput } from './thread-projections.ts'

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

test('two continuations of the same history keep their own messages at the same sequence', () => {
  const initial = held([queued('first')])

  const branch = (text: string) => {
    const next = [
      ...initial,
      {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make('reply'),
        item: { _tag: 'AssistantText', text },
        sequence: 2,
        recordedAt: null,
      } as const,
    ]

    followHistory(initial, next)

    return contextMessages(modelContext(next))
  }

  expect(branch('One')).toMatchObject([{ items: [{ text: 'One' }] }])
  expect(branch('Two')).toMatchObject([{ items: [{ text: 'Two' }] }])
})

test('a planned acceptance leaves the input queued in the saved history', () => {
  const saved = held([queued('first')])
  const planned = withAcceptedInput(saved, pendingInput(saved), runId)

  expect(pendingInput(planned)).toEqual([])
  expect(pendingInput(saved).map(accountOf)).toEqual(['first'])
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
