import { expect, test } from 'bun:test'

import { InputId, NoticeId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option, Stream } from 'effect'

import {
  answer,
  exec,
  overflow,
  responseEnded,
  scriptedProvider,
  stop,
  stubModel,
  testTool,
  thread,
  toolCall,
} from './agent-loop.fixture.ts'
import { forkPoint } from './fork-point.ts'
import { summarizeInheritedHistory } from './inherited-compaction.ts'
import type { ModelRequest } from './model-provider.ts'
import { ParentThreads } from './parent-threads.ts'
import { makeRequestInheritance } from './request-inheritance.ts'
import { side, sideChatScenario } from './side-chat.fixture.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { projectOpenTasks, projectPendingQuestion, projectThreadStatus } from './thread-status.ts'
import { ThreadStore } from './thread-store.ts'

const roleNote = [
  '# Side chat',
  'You are in a side chat. The user opened it beside thread "thread", the parent, to ask about its work. The parent goes on without you and does not see this conversation.',
  'Everything above this note belongs to the parent: every message, every compacted history and every sequence number. "This thread" above means the parent. You see it through sequence 17.',
  [
    'Recall reads the parent only when you pass log.thread, also for events after that sequence:',
    'text(await tools.recall({ log: { thread: "thread" }, sequence: NUMBER }))',
    'text(await tools.recall({ log: { thread: "thread", search: "subject" } }))',
    'If a note above names another thread, pass the ID of that thread for what the note covers.',
  ].join('\n'),
  'Plain recall, such as tools.recall("subject") or tools.recall({ sequence: NUMBER }), reads only this side chat. Use it for sequence numbers and compacted history below this note, unless the line is about the parent.',
]

const observed = 'The parent thread is running. Its history ends at sequence 42.'

const user = (text: string) => ({ _tag: 'UserMessage', attachments: [], mentions: [], text })

const counting = (executed: Array<string>, name: string) =>
  testTool(name, {
    lockMode: 'none',
    run: () =>
      Effect.sync(() => {
        executed.push(name)

        return `${name} ran`
      }),
  })

const roomy = [{ ...stubModel, contextWindow: 32_000 }]

const mixedWork = () =>
  Stream.make(
    exec('look', 'text(await tools.read({}))'),
    toolCall('delegate', 'task', { task: 'Count the files.' }),
    responseEnded('ToolUse'),
  )

test('a side chat repeats the parent request and owns none of its open work', async () => {
  const provider = scriptedProvider(
    [mixedWork, answer('It counts files.'), answer('Still counting.')],
    roomy,
  )

  const tools = [counting([], 'read')]

  const events = await sideChatScenario(provider, tools, (turn) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* turn(thread, 'Check the API.')

      const before = yield* store.read(thread)

      const { runId } = yield* Effect.fromNullishOr(
        before.find((event) => event._tag === 'InputAccepted'),
      )

      yield* store.appendBatch(thread, [
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('open'),
          item: {
            _tag: 'ToolCall',
            name: 'exec',
            toolCallId: ToolCallId.make('build'),
            arguments: { code: 'await tools.exec_command({ cmd: "build" })' },
          },
        },
        {
          _tag: 'ResponseEnded',
          runId,
          responseId: ResponseId.make('open'),
          decision: 'Continue',
          model: 'stub',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          promptCharacters: 0,
        },
        { _tag: 'ToolCallStarted', runId, toolCallId: ToolCallId.make('build') },
        {
          _tag: 'ThreadNoticeQueued',
          notice: NoticeId.make('hold'),
          source: ThreadId.make('other'),
          text: 'Hold the release.',
        },
        {
          _tag: 'CommandSessionOpened',
          runId,
          sessionId: 7,
          background: {
            id: 7,
            name: 'Deploy',
            command: 'deploy',
            status: 'running',
            completion: 'resume',
            startedAt: 1,
            lastLine: '',
          },
        },
      ])

      const parent = yield* store.read(thread)

      const place = {
        inherited: { from: thread, through: forkPoint(parent) },
        sideChat: 'ReadOnly',
      } as const

      yield* turn(side, 'What is it doing?', place)

      yield* turn(side, 'And now?', place)

      expect(yield* store.read(thread)).toEqual(parent)

      return yield* store.read(side)
    }),
  )

  const [parentRequest, first, second] = [0, 1, 2].map(provider.requestAt)

  if (!parentRequest || !first || !second) {
    throw new Error('Expected three requests')
  }

  expect(first.messages.slice(0, 1)).toEqual([...parentRequest.messages])

  expect(first.messages).toMatchObject([
    user('Check the API.'),
    { _tag: 'ModelResponse', responseId: parentRequest.responseId },
    {
      _tag: 'ToolResult',
      toolCallId: 'look',
      outcome: { _tag: 'Completed', content: expect.stringContaining('read ran') },
    },
    {
      _tag: 'ToolResult',
      toolCallId: 'task',
      outcome: { _tag: 'Completed', content: expect.stringContaining('is still working') },
    },
    { _tag: 'ModelResponse', responseId: 'open' },
    {
      _tag: 'ToolResult',
      toolCallId: 'build',
      outcome: {
        _tag: 'Completed',
        content:
          'This tool call was still running when the side chat opened. It has no result here.',
      },
    },
    { _tag: 'RunNote', text: expect.stringContaining(roleNote.join('\n\n')) },
    user('What is it doing?'),
    { _tag: 'RunNote', text: observed },
  ])

  expect(second.messages.slice(0, first.messages.length)).toEqual([...first.messages])

  expect(JSON.stringify(first.tools)).toBe(JSON.stringify(parentRequest.tools))

  expect(first.tools.map(({ name }) => name)).toEqual(
    expect.arrayContaining(['exec', 'wait', 'ask', 'delegate', 'start_thread', 'message_thread']),
  )

  expect([first.systemPrompt, second.systemPrompt]).toEqual(['Fixture prompt', 'Fixture prompt'])
  expect([parentRequest.cacheThread, first.cacheThread]).toEqual([undefined, thread])

  expect(events.map(({ _tag }) => _tag)).toEqual([
    'InputQueued',
    'InputAccepted',
    'ParentObserved',
    'ItemCompleted',
    'ResponseEnded',
    'RunEnded',
    'InputQueued',
    'InputAccepted',
    'ParentObserved',
    'ItemCompleted',
    'ResponseEnded',
    'RunEnded',
  ])

  expect(projectOpenTasks(events)).toEqual([])
  expect(projectPendingQuestion(events)).toBeUndefined()
  expect(projectThreadStatus(events, 0, false).status).toBe('Done')
})

const readOnly =
  'This side chat is read-only. Ask the user to allow changes, or read the file instead.'

const never = (name: string) =>
  `A side chat can never use ${name}. Only an ordinary thread can. Tell the user what you need, or answer without it.`

const nestedCalls = `
  for (const name of ['read', 'exec_command', 'apply_patch', 'watch', 'brand_new']) {
    try { text(await tools[name]({})) } catch (error) { text(error.message) }
  }
`

const attempt = () =>
  Stream.make(
    toolCall('delegate', 'task', { task: 'Fix it.' }),
    toolCall('message_worker', 'message', { worker: 'worker', text: 'Go on.' }),
    toolCall('stop_worker', 'halt', { worker: 'worker' }),
    toolCall('start_thread', 'start', { title: 'New', task: 'Fix it.', checkout: 'current' }),
    exec('cell', nestedCalls),
    responseEnded('ToolUse'),
  )

test.each([
  ['ReadOnly', ['read'], ['read ran', readOnly, readOnly, never('watch'), never('brand_new')]],
  [
    'Edits',
    ['read', 'exec_command', 'apply_patch'],
    ['read ran', 'exec_command ran', 'apply_patch ran', never('watch'), never('brand_new')],
  ],
] as const)('a %s side chat runs only the calls on its list', async (sideChat, ran, printed) => {
  const executed: Array<string> = []

  const provider = scriptedProvider([stop, attempt, stop])

  const tools = ['read', 'exec_command', 'apply_patch', 'watch', 'brand_new'].map((name) =>
    counting(executed, name),
  )

  const events = await sideChatScenario(provider, tools, (turn) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* turn(thread, 'Start.')

      const through = forkPoint(yield* store.read(thread))

      yield* turn(side, 'Fix it.', { inherited: { from: thread, through }, sideChat })

      return yield* store.read(side)
    }),
  )

  const results = provider
    .requestAt(2)
    .messages.flatMap((message) => (message._tag === 'ToolResult' ? [message] : []))

  expect(results.slice(0, 4)).toMatchObject([
    { toolCallId: 'task', outcome: { _tag: 'Failed', message: never('delegate') } },
    { toolCallId: 'message', outcome: { _tag: 'Failed', message: never('message_worker') } },
    { toolCallId: 'halt', outcome: { _tag: 'Failed', message: never('stop_worker') } },
    { toolCallId: 'start', outcome: { _tag: 'Failed', message: never('start_thread') } },
  ])

  for (const line of printed) {
    expect(JSON.stringify(results[4])).toContain(line)
  }

  expect(executed).toEqual([...ran])

  expect(
    events.filter(({ _tag }) =>
      ['TaskDelegated', 'WorkerMessaged', 'ThreadRequested'].includes(_tag),
    ),
  ).toEqual([])
})

const runId = RunId.make('run')
const later = RunId.make('later')

const item = (responseId: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make(responseId),
  item: { _tag: 'AssistantText', text: 'Text' },
})

const queued: ThreadEventData = {
  _tag: 'InputQueued',
  inputId: InputId.make('input'),
  text: 'Go',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
}

const accepted = (run: RunId): ThreadEventData => ({
  _tag: 'InputAccepted',
  inputId: InputId.make('input'),
  runId: run,
})

const responseEnd: ThreadEventData = {
  _tag: 'ResponseEnded',
  runId,
  responseId: ResponseId.make('one'),
  decision: 'Continue',
  model: 'stub',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 0,
}

test.each([
  ['an empty history', [], 0],
  ['a run without a response', [queued, accepted(runId)], 2],
  ['an ended response', [queued, accepted(runId), item('one'), item('one'), responseEnd], 5],
  [
    'an open response with an input queued during it',
    [queued, accepted(runId), item('one'), responseEnd, item('two'), queued, item('two')],
    4,
  ],
  [
    'a response that a restart cut short',
    [queued, accepted(runId), item('one'), queued, accepted(later)],
    5,
  ],
  [
    'a cancelled response',
    [queued, accepted(runId), item('one'), { _tag: 'RunCancelled', runId }],
    4,
  ],
  [
    'a response that an account fallback abandoned',
    [
      queued,
      accepted(runId),
      item('one'),
      { _tag: 'ProviderAccountBound', runId, account: 'b', fallbackFrom: 'a' },
    ],
    4,
  ],
  [
    'an open response after the first account binding',
    [queued, accepted(runId), item('one'), { _tag: 'ProviderAccountBound', runId, account: 'a' }],
    2,
  ],
  [
    'a response that restart recovery closed',
    [
      queued,
      accepted(runId),
      item('one'),
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: ToolCallId.make('call'),
        outcome: { _tag: 'NotRunAfterRestart' },
      },
    ],
    4,
  ],
] satisfies ReadonlyArray<[string, ReadonlyArray<ThreadEventData>, number]>)(
  'the fork point of %s leaves out only an open response',
  (_name, events, expected) => {
    expect(forkPoint(sequenced(events))).toBe(expected)
  },
)

const long = (label: string) => `${label} ${'x'.repeat(40_000)}`

const roleNotes = ({ messages }: ModelRequest) =>
  messages.filter((message) => message._tag === 'RunNote' && message.text.startsWith('# Side chat'))

const compactionTags = (events: ReadonlyArray<ThreadEvent>) =>
  events.flatMap((event) =>
    event._tag === 'InheritedHistoryCompacted' || event._tag === 'HistoryCompacted'
      ? [[event._tag, event.firstKept]]
      : [],
  )

test('compacts the inherited part first and keeps the role note through both compactions', async () => {
  const provider = scriptedProvider(
    [
      answer(long('parent one')),
      answer('parent two'),
      answer(long('side one')),
      answer('side two'),
      answer('side three'),
    ],
    [{ ...stubModel, contextWindow: 16_000 }],
  )

  const events = await sideChatScenario(provider, [], (turn) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* turn(thread, 'Read the plan.')

      yield* turn(thread, 'Shorten it.')

      const parent = yield* store.read(thread)
      const through = forkPoint(parent)
      const place = { inherited: { from: thread, through }, sideChat: 'ReadOnly' } as const

      yield* turn(side, 'What changed?', place)

      yield* turn(side, 'Why?', place)

      yield* turn(side, 'Thanks.', place)

      expect(through).toBe(10)
      expect(yield* store.read(thread)).toEqual(parent)

      return yield* store.read(side)
    }),
  )

  expect(compactionTags(events)).toEqual([
    ['InheritedHistoryCompacted', 7],
    ['InheritedHistoryCompacted', 11],
    ['HistoryCompacted', 9],
  ])

  const [first, last] = [provider.requestAt(2), provider.requestAt(4)]

  expect(first.messages).toMatchObject([
    {
      _tag: 'RunNote',
      text: expect.stringMatching(
        /^# Compacted history of thread "thread"\n.*They are not events of this thread\..*recall\(\{ log: \{ thread: "thread" \}, sequence: NUMBER \}\).*- \[1\] Read the plan\./su,
      ),
    },
    user('Shorten it.'),
    { _tag: 'ModelResponse', items: [{ text: 'parent two' }] },
    { _tag: 'RunNote', text: expect.stringContaining('# Side chat') },
    user('What changed?'),
    { _tag: 'RunNote', text: observed },
  ])

  expect(provider.requests.slice(2).map((request) => roleNotes(request).length)).toEqual([1, 1, 1])

  expect(last.messages.slice(0, 4)).toMatchObject([
    { _tag: 'RunNote', text: expect.stringContaining('- [6] Shorten it.') },
    { _tag: 'RunNote', text: expect.stringContaining('# Side chat') },
    { _tag: 'RunNote', text: expect.stringContaining('- [1] What changed?') },
    user('Why?'),
  ])
})

test('an overflow on the first request compacts the inherited part and repeats the request', async () => {
  const provider = scriptedProvider([answer(long('one')), answer('two'), overflow, stop], roomy)

  const events = await sideChatScenario(provider, [], (turn) =>
    Effect.gen(function* () {
      const store = yield* ThreadStore

      yield* turn(thread, 'Read the plan.')

      yield* turn(thread, 'Shorten it.')

      const through = forkPoint(yield* store.read(thread))

      yield* turn(side, 'What changed?', {
        inherited: { from: thread, through },
        sideChat: 'ReadOnly',
      })

      return yield* store.read(side)
    }),
  )

  expect(compactionTags(events)).toEqual([['InheritedHistoryCompacted', 7]])
  expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded' })
  expect(roleNotes(provider.requestAt(3))).toHaveLength(1)
  expect(JSON.stringify(provider.requestAt(2).messages).length).toBeGreaterThan(40_000)
  expect(JSON.stringify(provider.requestAt(3).messages).length).toBeLessThan(8000)
})

test('a side chat of an opened thread repeats both inherited parts, also after a summary', async () => {
  const opened = ThreadId.make('opened')
  const provider = scriptedProvider([answer('one'), answer('two'), answer('three'), stop], roomy)
  const links = new Map([[opened, { from: thread, through: 5 }]])

  await sideChatScenario(
    provider,
    [],
    (turn) =>
      Effect.gen(function* () {
        const store = yield* ThreadStore

        yield* turn(thread, 'Read the plan.')

        yield* turn(opened, 'Work alone.', { inherited: { from: thread, through: 5 } })

        const through = forkPoint(yield* store.read(opened))
        const inherited = { from: opened, through }

        yield* turn(side, 'What is this?', { inherited, sideChat: 'ReadOnly' })

        const parents = yield* ParentThreads

        const summary = summarizeInheritedHistory(
          yield* parents.history(inherited),
          undefined,
          runId,
          { budget: 4000, fileOperations: () => [] },
        )

        expect(summary).toMatchObject({ firstKept: through + 1, dropped: 0 })
        expect(summary.summary).toContain('- [1] (from thread "thread") Read the plan.')
        expect(summary.summary).toContain('Work alone.')

        yield* store.append(side, summary)

        yield* turn(side, 'Still there?', { inherited, sideChat: 'ReadOnly' })
      }),
    links,
  )

  const [openedRequest, nested, summarized] = [1, 2, 3].map(provider.requestAt)

  expect(openedRequest?.cacheThread).toBeUndefined()

  expect(openedRequest?.messages).toMatchObject([
    user('Read the plan.'),
    { _tag: 'ModelResponse' },
    { _tag: 'RunNote', text: expect.stringContaining('# Opened from a side chat') },
    user('Work alone.'),
  ])

  expect(nested?.messages.slice(0, 4)).toEqual([...(openedRequest?.messages ?? [])])
  expect(nested?.cacheThread).toBe(opened)

  expect(summarized?.messages.slice(0, 2)).toMatchObject([
    { _tag: 'RunNote', text: expect.stringContaining('# Compacted history of thread "opened"') },
    { _tag: 'RunNote', text: expect.stringContaining('# Side chat') },
  ])
})

test('a covered side chat reads only the last run of its parent', async () => {
  const link = { from: thread, through: 5 }
  const run = { runId, events: sequenced([queued, accepted(runId)]) }

  const inheritance = makeRequestInheritance(
    { inherited: link, sideChat: 'ReadOnly' },
    Option.none(),
    {
      history: () => Effect.die('Unexpected read of the parent history.'),
      lastRun: () => Effect.succeed(run),
      status: () => Effect.die('Unexpected read of the parent status.'),
    },
  )

  if (!inheritance) {
    throw new Error('Expected an inheritance')
  }

  const covering = sequenced([
    {
      _tag: 'InheritedHistoryCompacted',
      runId,
      firstKept: 6,
      excerpts: [],
      dropped: 0,
      summary: 'Summary',
    },
  ])

  const history = await Effect.runPromise(inheritance.load(covering))

  expect(history).toBeUndefined()

  expect(await Effect.runPromise(inheritance.toolOwner(history))).toEqual({
    threadId: thread,
    ...run,
  })
})
