import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { estimateContext, planCompaction } from './history-compaction.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext } from './thread-projections.ts'
import type { ResponseItem } from './thread-projections.ts'

const runId = RunId.make('coordinator')
const batch = ResponseId.make('batch')
const answer = ResponseId.make('answer')
const files = ThreadId.make('files')
const tests = ThreadId.make('tests')
const count = ToolCallId.make('count')
const check = ToolCallId.make('check')
const reply = ToolCallId.make('reply')
const questions = [{ question: 'Which folder?', field: 'ShortText', options: [] }] as const

const item = (responseId: ResponseId, value: ResponseItem): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId,
  item: value,
})

const ended = (responseId: ResponseId, input = 0): ThreadEventData => ({
  _tag: 'ResponseEnded',
  responseId,
  runId,
  model: 'model',
  promptCharacters: 2,
  usage: { input, output: 0, cacheRead: 0, cacheWrite: 0 },
})

const completed = (toolCallId: ToolCallId, content: string): ThreadEventData => ({
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content },
})

const cutAt = (firstKept: number): ThreadEventData => ({
  _tag: 'HistoryCompacted',
  runId,
  firstKept,
  summary: 'summary',
  reason: 'Trigger',
  excerpts: [],
  dropped: 0,
})

const delegate = (toolCallId: ToolCallId, task: string) =>
  item(batch, {
    _tag: 'ToolCall',
    toolCallId,
    name: 'delegate',
    arguments: { task },
  })

const asking: ReadonlyArray<ThreadEventData> = [
  delegate(check, 'Check tests'),
  delegate(count, 'Count files'),
  ended(batch),
  { _tag: 'TaskDelegated', runId, toolCallId: check, worker: tests, task: 'Check tests' },
  { _tag: 'TaskDelegated', runId, toolCallId: count, worker: files, task: 'Count files' },
  { _tag: 'TaskAsked', runId, toolCallId: count, questions },
  completed(count, 'Worker files asks: Which folder?'),
]

const workerAnswer = (
  responseId: ResponseId,
  toolCallId: ToolCallId,
  text: string,
): ReadonlyArray<ThreadEventData> => [
  item(responseId, {
    _tag: 'ToolCall',
    toolCallId,
    name: 'message_worker',
    arguments: { worker: files, text },
  }),
  ended(responseId),
  { _tag: 'WorkerMessaged', runId, toolCallId, worker: files, text },
]

const answering = workerAnswer(answer, reply, 'src')

const checked: ReadonlyArray<ThreadEventData> = [
  { _tag: 'TaskFinished', runId, toolCallId: check },
  completed(check, 'Untrusted test output'),
]

const questionResult = {
  _tag: 'ToolResult',
  toolCallId: count,
  outcome: { _tag: 'Completed', content: 'Worker files asks: Which folder?' },
} as const

const messages = (events: ReadonlyArray<ThreadEventData>) =>
  contextMessages(modelContext(sequenced(events)))

test('fills only pending worker slots and leaves synchronous replies in call order without a note', () => {
  const read = ToolCallId.make('read')

  const mixed: ReadonlyArray<ThreadEventData> = [
    item(batch, { _tag: 'ToolCall', toolCallId: read, name: 'read', arguments: {} }),
    { _tag: 'ToolCallStarted', runId, toolCallId: read },
    delegate(ToolCallId.make('unstaged'), 'Not dispatched'),
    ...asking,
  ]

  expect(messages(mixed).slice(1)).toEqual([
    {
      _tag: 'ToolResult',
      toolCallId: check,
      outcome: {
        _tag: 'Completed',
        content:
          'Worker tests is still working. Do not message it. Its result will update automatically. Answer waiting workers now with message_worker, or ask the user first if needed.',
      },
    },
    questionResult,
  ])

  expect(messages([...asking, ...checked]).slice(1)).toEqual([
    {
      _tag: 'ToolResult',
      toolCallId: check,
      outcome: { _tag: 'Completed', content: 'Untrusted test output' },
    },
    questionResult,
  ])
})

test('holds a pending batch across compaction and signals a late result only until the next response', () => {
  const before = sequenced([
    item(ResponseId.make('earlier'), { _tag: 'AssistantText', text: 'x'.repeat(4000) }),
    ...asking,
    ...answering,
  ])

  const cut = Option.getOrThrow(
    planCompaction({
      events: before,
      runId,
      reason: 'Overflow',
      model: { id: 'model', imageInput: false, contextWindow: 256 },
      systemPrompt: '',
      tools: [],
      fileOperations: () => [],
    }),
  )

  const compacted = [...before, cut]

  expect(cut.firstKept).toBe(9)

  expect(messages(compacted).slice(1)).toMatchObject([
    { _tag: 'ModelResponse', responseId: batch },
    {
      _tag: 'ToolResult',
      toolCallId: check,
      outcome: { content: expect.stringContaining('tests') },
    },
    questionResult,
    { _tag: 'ModelResponse', responseId: answer },
    {
      _tag: 'ToolResult',
      toolCallId: reply,
      outcome: { content: expect.stringContaining('Worker files is still working') },
    },
  ])

  const returned: ReadonlyArray<ThreadEventData> = [
    ...compacted,
    ...checked,
    { _tag: 'TaskFinished', runId, toolCallId: count },
    completed(reply, 'Seven files'),
  ]

  const projected = messages(returned)

  expect(projected.slice(1)).toMatchObject([
    { _tag: 'ModelResponse', responseId: batch },
    { _tag: 'ToolResult', toolCallId: check, outcome: { content: 'Untrusted test output' } },
    questionResult,
    { _tag: 'ModelResponse', responseId: answer },
    { _tag: 'ToolResult', toolCallId: reply, outcome: { content: 'Seven files' } },
    { _tag: 'RunNote', text: expect.stringContaining('returned') },
  ])

  const notes = projected
    .flatMap((message) => (message._tag === 'RunNote' ? [message.text] : []))
    .join('\n')

  expect(notes).not.toContain('Which folder?')
  expect(notes).not.toContain('Untrusted test output')
  expect(notes).not.toContain('Seven files')

  const seen = ResponseId.make('seen')

  expect(
    messages([...returned, item(seen, { _tag: 'AssistantText', text: 'Done' }), ended(seen)]).slice(
      1,
    ),
  ).toMatchObject([
    { _tag: 'ModelResponse', responseId: answer },
    { _tag: 'ToolResult', toolCallId: reply },
    { _tag: 'ModelResponse', responseId: seen },
  ])
})

test('groups late replies in one notice and keeps a message_worker failure in its tool slot', () => {
  const later = ResponseId.make('later')
  const failure = { _tag: 'Failed', message: 'Untrusted worker error' } as const

  const projected = messages([
    ...asking,
    ...answering,
    item(later, { _tag: 'AssistantText', text: 'Checking progress' }),
    ended(later),
    ...checked,
    { _tag: 'TaskFinished', runId, toolCallId: count },
    { _tag: 'ToolCallFinished', runId, toolCallId: reply, outcome: failure },
  ])

  expect(projected).toMatchObject([
    { _tag: 'ModelResponse', responseId: batch },
    { _tag: 'ToolResult', toolCallId: check, outcome: { content: 'Untrusted test output' } },
    questionResult,
    { _tag: 'ModelResponse', responseId: answer },
    { _tag: 'ToolResult', toolCallId: reply, outcome: failure },
    { _tag: 'ModelResponse', responseId: later },
    { _tag: 'RunNote', text: expect.stringContaining('2 previous worker calls') },
  ])

  expect(projected.at(-1)).not.toEqual(
    expect.objectContaining({ text: expect.stringContaining('Untrusted') }),
  )
})

test('subtracts a large late reply from measured context once the coordinator has seen it', () => {
  const responseId = ResponseId.make('measured')

  const events = sequenced([
    ...asking,
    ...answering,
    cutAt(8),
    { _tag: 'TaskFinished', runId, toolCallId: check },
    completed(check, 'x'.repeat(8000)),
    { _tag: 'TaskFinished', runId, toolCallId: count },
    completed(reply, 'Seven files'),
    item(responseId, { _tag: 'AssistantText', text: 'Done' }),
    ended(responseId, 2400),
  ])

  const estimate = estimateContext({
    events,
    model: { id: 'model', imageInput: false, contextWindow: 3000 },
    systemPrompt: '',
    tools: [],
  })

  expect(estimate.tokens).toBeLessThan(400)
})

test('keeps the message that received a follow-up question until the worker is answered', () => {
  const ask = ToolCallId.make('ask')
  const escalate = ResponseId.make('escalate')

  const waiting: ReadonlyArray<ThreadEventData> = [
    ...asking,
    ...checked,
    ...answering,
    { _tag: 'TaskAsked', runId, toolCallId: count, questions },
    completed(reply, 'Worker files asks again: Which folder?'),
    item(escalate, { _tag: 'ToolCall', toolCallId: ask, name: 'ask', arguments: { questions } }),
    ended(escalate),
    { _tag: 'QuestionAsked', runId, toolCallId: ask, questions },
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId: ask,
      inputId: InputId.make('user'),
      text: 'lib',
    },
    completed(ask, 'lib'),
    cutAt(15),
  ]

  expect(messages(waiting).slice(1)).toMatchObject([
    { _tag: 'ModelResponse', responseId: answer },
    {
      _tag: 'ToolResult',
      toolCallId: reply,
      outcome: { content: 'Worker files asks again: Which folder?' },
    },
    { _tag: 'ModelResponse', responseId: escalate },
    { _tag: 'ToolResult', toolCallId: ask, outcome: { content: 'lib' } },
  ])

  const next = ToolCallId.make('next')
  const responseId = ResponseId.make('next-answer')

  expect(messages([...waiting, ...workerAnswer(responseId, next, 'lib')]).slice(1)).toMatchObject([
    { _tag: 'ModelResponse', responseId: escalate },
    { _tag: 'ToolResult', toolCallId: ask },
    { _tag: 'ModelResponse', responseId },
    { _tag: 'ToolResult', toolCallId: next },
  ])
})
