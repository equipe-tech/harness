import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { contextProjection } from './context-prefix.ts'
import { estimateContext, planCompaction } from './history-compaction.ts'
import { appendHistory, followHistory } from './history-lineage.ts'
import { measuredContext } from './model-context.ts'
import { hasRequestImages } from './model-provider.ts'
import { projectRequestInput } from './request-attachments.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext, requestMessageBatches } from './thread-projections.ts'
import type { ModelMessage, ResponseItem } from './thread-projections.ts'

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

const text = (responseId: ResponseId, value: string) =>
  item(responseId, { _tag: 'AssistantText', text: value })

const summary = { _tag: 'RunNote', text: 'summary' } as const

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
          'Worker tests is still working. Do not message it. Its result will update automatically. Answer waiting workers now with message_worker, or ask the user first if needed. To stop or redirect it, call stop_worker. If you have nothing else to do, end your response, and its reply resumes you.',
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

test('keeps a response that a stored cut splits whole while the cut holds it', () => {
  const asked = ResponseId.make('asked')
  const ask = ToolCallId.make('ask')
  const call = { _tag: 'ToolCall', toolCallId: ask, name: 'ask', arguments: { questions } } as const

  expect(
    messages([
      text(asked, 'Asking first'),
      item(asked, call),
      ended(asked),
      { _tag: 'QuestionAsked', runId, toolCallId: ask, questions },
      {
        _tag: 'QuestionAnswered',
        runId,
        toolCallId: ask,
        inputId: InputId.make('user'),
        text: 'lib',
      },
      completed(ask, 'lib'),
      cutAt(2),
    ]),
  ).toEqual([
    summary,
    {
      _tag: 'ModelResponse',
      responseId: asked,
      items: [{ _tag: 'AssistantText', text: 'Asking first' }, call],
    },
    { _tag: 'ToolResult', toolCallId: ask, outcome: { _tag: 'Completed', content: 'lib' } },
  ])
})

test('drops every item of a response that a stored cut splits when nothing holds it', () => {
  const split = ResponseId.make('split')
  const kept = ResponseId.make('kept')

  expect(
    messages([
      text(split, 'Split start'),
      text(split, 'Split end'),
      ended(split),
      text(kept, 'Kept'),
      ended(kept),
      cutAt(2),
    ]),
  ).toEqual([
    summary,
    { _tag: 'ModelResponse', responseId: kept, items: [{ _tag: 'AssistantText', text: 'Kept' }] },
  ])
})

const inputId = InputId.make('start')

const request: ThreadEventData = {
  _tag: 'InputQueued',
  inputId,
  attachments: [],
  mentions: [],
  text: 'Start',
  delivery: 'Interrupt',
}

test('a reused compacted tail keeps the summary and held input before both responses', () => {
  const events = sequenced([
    request,
    { _tag: 'InputAccepted', runId, inputId },
    text(batch, 'First'),
    ended(batch),
    cutAt(3),
    text(answer, 'Second'),
  ])

  const compacted = events.slice(0, -1)

  followHistory(undefined, compacted)

  const before = modelContext(compacted)

  followHistory(compacted, events)

  const current = modelContext(events)

  expect(current.tail[0]).toBe(before.tail[0])

  expect(contextMessages(current)).toEqual([
    summary,
    { _tag: 'UserMessage', text: 'Start', attachments: [], mentions: [] },
    { _tag: 'ModelResponse', responseId: batch, items: [{ _tag: 'AssistantText', text: 'First' }] },
    {
      _tag: 'ModelResponse',
      responseId: answer,
      items: [{ _tag: 'AssistantText', text: 'Second' }],
    },
  ])

  const estimate = estimateContext(
    {
      events,
      model: { id: 'model', imageInput: false, contextWindow: 3000 },
      systemPrompt: 'go',
      tools: [],
    },
    current,
  )

  expect(estimate).toEqual({ tokens: 69, charactersPerToken: 4 })
})

test('a cached cancellation note stops naming a session once it closes', () => {
  const running = ResponseId.make('running')

  const events = sequenced([
    { _tag: 'CommandSessionOpened', runId, sessionId: 3 },
    text(running, 'Running tests'),
    ended(running),
    cutAt(2),
    { _tag: 'RunCancelled', runId },
    request,
    { _tag: 'CommandSessionClosed', runId, sessionId: 3, reason: 'Exited' },
  ])

  const cancelled = events.slice(0, -2)
  const queued = events.slice(0, -1)

  followHistory(undefined, cancelled)

  const before = modelContext(cancelled)

  followHistory(cancelled, queued)

  const open = modelContext(queued)

  expect(open.tail.at(-1)).toBe(before.tail.at(-1))

  expect(contextMessages(open)).toMatchObject([
    summary,
    { _tag: 'ModelResponse', responseId: running },
    { _tag: 'RunNote', text: expect.stringContaining('command sessions 3 running') },
  ])

  followHistory(queued, events)

  expect(contextMessages(modelContext(events)).at(-1)).toEqual({
    _tag: 'RunNote',
    text: 'The user cancelled the run. Tools may have partly run, and command sessions may still be running.',
  })
})

test('holds a worker call whose unseen reply arrived before the cut', () => {
  const call = {
    _tag: 'ToolCall',
    toolCallId: check,
    name: 'delegate',
    arguments: { task: 'Check tests' },
  } as const

  expect(
    messages([
      item(batch, call),
      ended(batch),
      { _tag: 'TaskDelegated', runId, toolCallId: check, worker: tests, task: 'Check tests' },
      { _tag: 'TaskFinished', runId, toolCallId: check },
      completed(check, 'Tests pass'),
      cutAt(6),
    ]),
  ).toEqual([
    summary,
    { _tag: 'ModelResponse', responseId: batch, items: [call] },
    {
      _tag: 'ToolResult',
      toolCallId: check,
      outcome: { _tag: 'Completed', content: 'Tests pass' },
    },
  ])
})

const turnEvents = (turn: number): ReadonlyArray<ThreadEventData> => {
  const turnInput = InputId.make(`in-${turn}`)
  const turnRun = RunId.make(`run-${turn}`)
  const turnResponse = ResponseId.make(`resp-${turn}`)

  return [
    {
      _tag: 'InputQueued',
      inputId: turnInput,
      attachments: [],
      mentions: [],
      text: `Turn ${turn}`,
      delivery: 'FollowUp',
    },
    { _tag: 'InputAccepted', runId: turnRun, inputId: turnInput },
    {
      _tag: 'ItemCompleted',
      runId: turnRun,
      responseId: turnResponse,
      item: { _tag: 'AssistantText', text: `Reply ${turn}` },
    },
    {
      _tag: 'ResponseEnded',
      runId: turnRun,
      responseId: turnResponse,
      decision: 'End',
      model: 'model',
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 100,
    },
    { _tag: 'RunEnded', runId: turnRun },
  ]
}

test('advancing saved context prefixes projects incrementally while bounding retained batch depth', () => {
  const projectedTailSizes: Array<number> = []

  const countTail = contextProjection(
    (context) => {
      projectedTailSizes.push(context.tail.length)

      return { count: context.tail.length }
    },
    (earlier, recent) => ({ count: earlier.count + recent.count }),
  )

  const all = sequenced(Array.from({ length: 30 }, (_, index) => turnEvents(index + 1)).flat())
  let current: ReadonlyArray<ThreadEvent> = all.slice(0, 5)

  followHistory(undefined, current)

  let lastMessages = contextMessages(measuredContext(current))

  expect(countTail(measuredContext(current)).count).toBe(2)

  for (let turn = 2; turn <= 30; turn += 1) {
    current = appendHistory(current, all.slice((turn - 1) * 5, turn * 5))

    const context = measuredContext(current)

    expect(countTail(context).count).toBe(turn * 2)

    lastMessages = contextMessages(context)

    expect(hasRequestImages(lastMessages)).toBe(false)
  }

  expect(Math.max(...projectedTailSizes)).toBeLessThanOrEqual(20)

  let depth = 0
  let cursor = requestMessageBatches(lastMessages)

  while (cursor) {
    depth += 1

    cursor = requestMessageBatches(cursor.earlier)
  }

  expect(depth).toBeLessThanOrEqual(2)

  const expected: ReadonlyArray<ModelMessage> = Array.from(
    { length: 30 },
    (_, index): ReadonlyArray<ModelMessage> => {
      const turn = index + 1

      return [
        { _tag: 'UserMessage', text: `Turn ${turn}`, attachments: [], mentions: [] },
        {
          _tag: 'ModelResponse',
          responseId: ResponseId.make(`resp-${turn}`),
          items: [{ _tag: 'AssistantText', text: `Reply ${turn}` }],
        },
      ]
    },
  ).flat()

  expect(lastMessages).toEqual(expected)
})

test('trims a trailing input acceptance without flattening the saved prefix', () => {
  const all = sequenced(Array.from({ length: 9 }, (_, index) => turnEvents(index + 1)).flat())
  let current: ReadonlyArray<ThreadEvent> = all.slice(0, 5)

  followHistory(undefined, current)

  const initialMessages = contextMessages(measuredContext(current))

  current = appendHistory(current, all.slice(5, 42))

  measuredContext(current)

  current = appendHistory(current, all.slice(42, 43))

  const finalContext = measuredContext(current)
  const finalMessages = contextMessages(finalContext)

  expect(finalContext.tail.map(({ sequence }) => sequence)).toEqual([
    2, 3, 7, 8, 12, 13, 17, 18, 22, 23, 27, 28, 32, 33, 37, 38, 42, 43,
  ])

  const trimmedEarlier = requestMessageBatches(finalMessages)?.earlier

  expect(trimmedEarlier && requestMessageBatches(trimmedEarlier)?.earlier).toBe(initialMessages)
})

test('detaches superseded request-projected message batches when a later prefix advances', () => {
  const all = sequenced(Array.from({ length: 15 }, (_, index) => turnEvents(index + 1)).flat())
  let current: ReadonlyArray<ThreadEvent> = all.slice(0, 5)

  followHistory(undefined, current)

  const firstProjected = contextMessages(
    projectRequestInput(measuredContext(current), { imageInput: false }),
  )

  current = appendHistory(current, all.slice(5, 40))

  const retired = contextMessages(
    projectRequestInput(measuredContext(current), { imageInput: false }),
  )

  expect(requestMessageBatches(retired)?.earlier).toBe(firstProjected)

  current = appendHistory(current, all.slice(40, 75))

  contextMessages(projectRequestInput(measuredContext(current), { imageInput: false }))

  expect(requestMessageBatches(retired)).toBeUndefined()
  expect(retired).toHaveLength(16)
})
