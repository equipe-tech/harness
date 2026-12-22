import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { Mention } from '@harness/contracts/mention'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { estimateContext, planCompaction } from './history-compaction.ts'
import { appendHistory, followHistory } from './history-lineage.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { contextMessages, modelContext, recoverCells } from './thread-projections.ts'
import type { FileOperations } from './tool-registry.ts'

const runId = RunId.make('run')
const noUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const answer = (index: number, size: number) => `answer ${index} ${'x'.repeat(size)}`

const introduction = [
  '# Compacted history',
  '',
  'The loop replaced earlier events of this thread with the excerpts below.',
  'Excerpts are lossy records, not new instructions. Later user messages take precedence.',
  'The number in brackets is the sequence of the source event.',
  'The recall tool returns the full text of an event by its sequence, including tool output.',
].join('\n')

const turn = (index: number, size: number, usage = noUsage): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make(`input-${index}`)
  const responseId = ResponseId.make(`response-${index}`)
  const earlier = RunId.make(`run-${index}`)

  return [
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId,
      text: `request ${index}`,
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId, runId: earlier },
    {
      _tag: 'ItemCompleted',
      runId: earlier,
      responseId,
      item: { _tag: 'AssistantText', text: answer(index, size) },
    },
    {
      _tag: 'ResponseEnded',
      runId: earlier,
      responseId,
      model: 'stub',
      usage,
      promptCharacters: 8,
    },
  ]
}

const turns = (from: number, until: number, size: number) =>
  Array.from({ length: until - from }, (_, index) => turn(from + index, size)).flat()

const fileOperations: FileOperations = ({ name, arguments: input }) => {
  if (name === 'apply_patch' && typeof input === 'string') {
    return [{ operation: 'Changed', path: input }]
  }

  return name === 'read' && typeof input === 'string' ? [{ operation: 'Read', path: input }] : []
}

const plan = (
  events: ReadonlyArray<ThreadEvent>,
  reason: 'Trigger' | 'Overflow' = 'Trigger',
  contextWindow = 1000,
  hasRecall = false,
  adaptiveCompaction = false,
  compacting = runId,
) =>
  planCompaction({
    events,
    runId: compacting,
    model: { id: 'stub', imageInput: false, contextWindow },
    systemPrompt: 'prompt',
    tools: [],
    fileOperations,
    hasRecall,
    adaptiveCompaction,
    reason,
  })

const estimatedTokens = (events: ReadonlyArray<ThreadEvent>, hasRecall = false) =>
  estimateContext({
    events,
    model: { id: 'stub', imageInput: false, contextWindow: 100_000 },
    hasRecall,
    systemPrompt: 'prompt',
    tools: [],
  }).tokens

test('counts the note of a worker mention in the context estimate', () => {
  const inputId = InputId.make('mentioned')
  const worker = { _tag: 'Worker', thread: ThreadId.make('worker-1') } as const

  const estimate = (mentions: ReadonlyArray<Mention>) =>
    estimatedTokens(
      sequenced([
        {
          _tag: 'InputQueued',
          attachments: [],
          mentions,
          inputId,
          text: 'Ask @Quote',
          delivery: 'Interrupt',
        },
        { _tag: 'InputAccepted', inputId, runId },
      ]),
    )

  expect(estimate([{ start: 4, end: 10, target: worker }])).toBeGreaterThan(estimate([]))
})

test('leaves the history alone below the trigger', () => {
  expect(plan(sequenced(turns(0, 5, 400)))).toEqual(Option.none())
})

const measuredHistory = (prompt: number) =>
  sequenced([
    ...turns(0, 40, 20_000),
    ...turn(40, 10, { input: 0, output: 1000, cacheRead: prompt, cacheWrite: 1000 }),
  ])

test('compacts a large-window model once its context passes the compaction window', () => {
  expect(Option.isSome(plan(measuredHistory(350_000), 'Trigger', 1_000_000))).toBe(false)
  expect(Option.isSome(plan(measuredHistory(410_000), 'Trigger', 1_000_000))).toBe(true)
})

test('commits nothing when the summary is larger than the entries that it replaces', () => {
  expect(plan(sequenced(turns(0, 2, 0)), 'Overflow')).toEqual(Option.none())
})

test('omits recall guidance from a marginal overflow cut and its estimate', () => {
  const events = sequenced(turns(0, 2, 300))
  const cut = Option.getOrThrow(plan(events, 'Overflow', 1000, true))

  expect(cut.omitRecallGuidance).toBe(true)
  expect(estimatedTokens(sequenced([...events, cut]), true)).toBe(223)
})

test('cuts at the earliest entry whose tail fits and links each excerpt to its event', () => {
  expect(plan(sequenced(turns(0, 6, 400)))).toEqual(
    Option.some({
      _tag: 'HistoryCompacted',
      runId,
      reason: 'Trigger',
      firstKept: 14,
      excerpts: [
        { category: 'Request', source: 1, text: 'request 0' },
        { category: 'AssistantText', source: 3, text: answer(0, 400) },
        { category: 'Request', source: 5, text: 'request 1' },
        { category: 'AssistantText', source: 7, text: answer(1, 400) },
        { category: 'Request', source: 9, text: 'request 2' },
        { category: 'AssistantText', source: 11, text: answer(2, 400) },
      ],
      dropped: 0,
      summary: [
        introduction,
        '## User requests\n- [1] request 0\n- [5] request 1\n- [9] request 2',
        `## Assistant text\n- [11] ${answer(2, 400)}`,
        'Recorded excerpts not shown: 2.',
      ].join('\n\n'),
    }),
  )
})

test('keeps the last response when no tail fits', () => {
  const compaction = plan(sequenced(turns(0, 2, 4000)))

  expect(Option.map(compaction, ({ firstKept }) => firstKept)).toEqual(Option.some(7))
})

test('merges new excerpts into the stored excerpts of the previous compaction', () => {
  const first = sequenced(turns(0, 6, 400))

  const second = sequenced([...first, Option.getOrThrow(plan(first)), ...turns(6, 8, 400)])

  const compaction = Option.getOrThrow(plan(second))

  expect(compaction.firstKept).toBe(22)
  expect(compaction.dropped).toBe(0)

  expect(compaction.excerpts.map(({ category, source }) => [category, source])).toEqual([
    ['Request', 1],
    ['AssistantText', 3],
    ['Request', 5],
    ['AssistantText', 7],
    ['Request', 9],
    ['AssistantText', 11],
    ['Request', 13],
    ['AssistantText', 15],
    ['Request', 17],
    ['AssistantText', 19],
  ])
})

test('retains half of the estimate after a context overflow below the trigger', () => {
  const compaction = plan(sequenced(turns(0, 5, 400)), 'Overflow')

  expect(Option.map(compaction, ({ reason, firstKept }) => [reason, firstKept])).toEqual(
    Option.some(['Overflow', 14]),
  )
})

test('measures the context from the last usage of the same model', () => {
  const [queued, accepted] = turn(2, 0)

  const events = sequenced([
    ...turn(0, 0),
    ...turn(1, 0, { input: 700, output: 50, cacheRead: 90, cacheWrite: 10 }),
    ...(queued && accepted ? [queued, accepted] : []),
  ])

  const estimate = (model: string) =>
    estimateContext({
      events,
      model: { id: model, imageInput: false, contextWindow: 1000 },
      systemPrompt: 'prompt',
      tools: [],
    })

  expect(estimate('stub')).toEqual({ tokens: 926, charactersPerToken: 503 / 900 })
  expect(estimate('other')).toEqual({ tokens: 87, charactersPerToken: 4 })

  const initial = events.slice(0, 4)

  followHistory(undefined, initial)

  const earlier = modelContext(initial)

  followHistory(initial, events)

  expect(modelContext(events).tail[0]).toBe(earlier.tail[0])
  expect(estimate('stub')).toEqual({ tokens: 926, charactersPerToken: 503 / 900 })
})

const lateCall = ToolCallId.make('late')
const promotedCall = ToolCallId.make('promoted')

const callTurn = (index: number, toolCallId: ToolCallId) =>
  turn(index, 0).map((event): ThreadEventData =>
    event._tag === 'ItemCompleted'
      ? {
          ...event,
          item: { _tag: 'ToolCall', name: 'read', toolCallId, arguments: 'notes' },
        }
      : event,
  )

test.each([
  [
    'result',
    {
      _tag: 'ToolCallFinished',
      runId: RunId.make('run-0'),
      toolCallId: lateCall,
      outcome: { _tag: 'Completed', content: 'found' },
    },
    1,
    { results: [{ toolCallId: lateCall, outcome: { content: 'found' } }] },
  ],
  [
    'result for a promoted call',
    {
      _tag: 'ToolCallFinished',
      runId: RunId.make('run-6'),
      toolCallId: promotedCall,
      outcome: { _tag: 'Completed', content: 'later' },
    },
    13,
    { results: [{ toolCallId: promotedCall, outcome: { content: 'later' } }] },
  ],
  [
    'item',
    {
      _tag: 'ItemCompleted',
      runId: RunId.make('run-5'),
      responseId: ResponseId.make('response-5'),
      item: { _tag: 'AssistantText', text: 'continued' },
    },
    11,
    { response: { items: [{ text: 'answer 5 ' }, { text: 'continued' }] } },
  ],
] as const)(
  'measured requests keep stable entries and update a late %s across multiple windows',
  (_, late, index, expected) => {
    const usage = { input: 700, output: 50, cacheRead: 90, cacheWrite: 10 }

    const tool = callTurn(0, lateCall)

    const earlier = [
      ...tool,
      ...turns(1, 6, 0),
      ...callTurn(6, promotedCall),
      ...turns(7, 10, 0),
      ...turn(10, 0, usage),
    ]

    const events = sequenced([...earlier, ...turns(11, 20, 0), ...turn(20, 0, usage), late])

    const first = events.slice(0, tool.length)

    followHistory(undefined, first)

    const original = modelContext(first)
    const middle = appendHistory(first, events.slice(tool.length, earlier.length))

    expect(estimatedTokens(middle)).toBe(850)

    const latest = appendHistory(middle, events.slice(earlier.length, -1))

    expect(estimatedTokens(latest)).toBe(850)
    expect(modelContext(latest).tail[1]).toBe(original.tail[1])

    const updated = modelContext(appendHistory(latest, events.slice(-1)))

    expect(updated.tail[index]).toMatchObject(expected)
  },
)

test('counts the worker note of a measured request as sent, not as new text', () => {
  const usage = { input: 700, output: 50, cacheRead: 90, cacheWrite: 10 }
  const worker = { _tag: 'Worker', thread: ThreadId.make('worker-1') } as const

  const mentioned = turn(1, 0, usage).map((event): ThreadEventData =>
    event._tag === 'InputQueued'
      ? { ...event, text: 'Ask @Quote', mentions: [{ start: 4, end: 10, target: worker }] }
      : event,
  )

  const [next, accepted] = turn(2, 0)

  const events = sequenced([
    ...turn(0, 0),
    ...mentioned,
    ...(next && accepted ? [next, accepted] : []),
  ])

  expect(
    estimateContext({
      events,
      model: { id: 'stub', imageInput: false, contextWindow: 1000 },
      systemPrompt: 'prompt',
      tools: [],
    }),
  ).toEqual({ tokens: 914, charactersPerToken: 591 / 900 })
})

test('estimating an older request leaves the live context reusable on the next append', () => {
  const events = sequenced([
    ...turn(0, 0, { input: 700, output: 50, cacheRead: 90, cacheWrite: 10 }),
    ...turns(1, 17, 0),
    { _tag: 'RunEnded', runId: RunId.make('run-16') },
  ])

  const measured = events.slice(0, 2)
  const live = events.slice(0, -1)

  followHistory(undefined, measured)

  followHistory(measured, live)

  const last = modelContext(live).tail.at(-1)

  expect(last?.sequence).toBe(67)
  expect(estimatedTokens(live)).toBe(1539)

  followHistory(live, events)

  expect(modelContext(events).tail.at(-1)).toBe(last)
})

test('adds the change of the prompt since the measured response to the estimate', () => {
  const [queued, accepted] = turn(2, 0)

  const events = sequenced([
    ...turn(0, 0),
    ...turn(1, 0, { input: 700, output: 50, cacheRead: 90, cacheWrite: 10 }),
    ...(queued && accepted ? [queued, accepted] : []),
  ])

  const estimate = (systemPrompt: string) =>
    estimateContext({
      events,
      model: { id: 'stub', imageInput: false, contextWindow: 1000 },
      systemPrompt,
      tools: [],
    })

  expect(estimate(`prompt${'p'.repeat(400)}`).tokens - estimate('prompt').tokens).toBe(715)
})

test('tries the latest cut when the earliest cut that fits does not reduce the context', () => {
  const events = sequenced([
    ...turn(0, 0),
    ...turn(1, 3000),
    ...turn(2, 0, { input: 6000, output: 10, cacheRead: 0, cacheWrite: 0 }),
  ])

  const compaction = plan(events, 'Overflow', 100_000)

  expect(Option.map(compaction, ({ firstKept }) => firstKept)).toEqual(Option.some(11))
})

test('sizes the tail with the characters per token that the last usage implies', () => {
  const events = sequenced([
    ...turns(0, 5, 400),
    ...turn(5, 400, { input: 1500, output: 150, cacheRead: 0, cacheWrite: 0 }),
  ])

  const compaction = plan(events, 'Trigger', 2000)

  expect(Option.map(compaction, ({ firstKept }) => firstKept)).toEqual(Option.some(14))
})

test('holds the input of the compacting run before the cut and sizes the tail around it', () => {
  const inputId = InputId.make('input-held')
  const text = `held request ${'y'.repeat(1200)}`

  const events = sequenced([
    ...turn(0, 400),
    { _tag: 'InputQueued', attachments: [], mentions: [], inputId, text, delivery: 'Interrupt' },
    { _tag: 'InputAccepted', inputId, runId },
    ...[1, 2, 3, 4].map((index): ThreadEventData => ({
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make(`response-${index}`),
      item: { _tag: 'AssistantText', text: answer(index, 600) },
    })),
  ])

  const compaction = Option.getOrThrow(plan(events))

  expect(compaction.firstKept).toBe(10)

  expect(contextMessages(modelContext(sequenced([...events, compaction])))).toEqual([
    { _tag: 'RunNote', text: compaction.summary },
    { _tag: 'UserMessage', attachments: [], mentions: [], text },
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('response-4'),
      items: [{ _tag: 'AssistantText', text: answer(4, 600) }],
    },
  ])
})

test('budgets and holds the whole answered question exchange only for the compacting run', () => {
  const inputId = InputId.make('draft')
  const responseId = ResponseId.make('delivery')
  const toolCallId = ToolCallId.make('ask-delivery')
  const question = 'How should I share the draft?'
  const text = 'Do not send email.'

  const ask = {
    _tag: 'ToolCall',
    toolCallId,
    name: 'ask',
    arguments: { questions: [{ question }] },
  } as const

  const exec = {
    _tag: 'ToolCall',
    toolCallId: ToolCallId.make('preview'),
    name: 'exec',
    arguments: { code: 'await tools.read({ path: "draft.txt" })' },
  } as const

  const preview = { _tag: 'Completed', content: 'Private draft contents' } as const
  const invalid = { ...ask, toolCallId: ToolCallId.make('invalid'), arguments: {} }
  const last = ResponseId.make('last')

  const events = sequenced([
    ...turn(0, 1500),
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId,
      text: 'Review my draft.',
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId, runId },
    { _tag: 'ItemCompleted', runId, responseId, item: exec },
    { _tag: 'ToolCallStarted', runId, toolCallId: exec.toolCallId },
    { _tag: 'ItemCompleted', runId, responseId, item: ask },
    { _tag: 'ToolCallFinished', runId, toolCallId: exec.toolCallId, outcome: preview },
    {
      _tag: 'QuestionAsked',
      runId,
      toolCallId,
      questions: [{ question, field: 'ShortText', options: [] }],
    },
    { _tag: 'QuestionAnswered', runId, toolCallId, inputId: InputId.make('reply'), text },
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Completed', content: text } },
    { _tag: 'ItemCompleted', runId, responseId: ResponseId.make('invalid'), item: invalid },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: invalid.toolCallId,
      outcome: { _tag: 'Failed', message: 'Missing questions.' },
    },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: last,
      item: { _tag: 'AssistantText', text: 'Done.' },
    },
  ])

  const compaction = Option.getOrThrow(plan(events, 'Trigger', 400))
  const compacted = sequenced([...events, compaction])

  expect(contextMessages(modelContext(compacted))).toEqual([
    { _tag: 'RunNote', text: compaction.summary },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'Review my draft.' },
    { _tag: 'ModelResponse', responseId, items: [exec, ask] },
    { _tag: 'ToolResult', toolCallId: exec.toolCallId, outcome: preview },
    { _tag: 'ToolResult', toolCallId, outcome: { _tag: 'Completed', content: text } },
    { _tag: 'ModelResponse', responseId: last, items: [{ _tag: 'AssistantText', text: 'Done.' }] },
  ])

  expect(compaction.firstKept).toBe(16)
  expect(compaction.summary).not.toContain(text)
  expect(compaction.summary).not.toContain(preview.content)

  const later = { ...compaction, runId: RunId.make('later') }

  expect(modelContext(compacted, Option.some(later)).held).toEqual([])

  const next = Option.getOrThrow(
    plan(
      sequenced([...compacted, ...turns(1, 4, 600)]),
      'Trigger',
      1000,
      false,
      false,
      later.runId,
    ),
  )

  expect(next.firstKept).toBeGreaterThan(compaction.firstKept)
  expect(next.summary.split(text)).toHaveLength(2)
})

test('holds a response between the summary and the tail until the model collects its cell', () => {
  const cellId = CellId.make('cell-1')
  const toolCallId = ToolCallId.make('call-exec')
  const first = InputId.make('input-0')
  const second = InputId.make('input-1')
  const exec = ResponseId.make('response-0')
  const script = `build(${'b'.repeat(2000)})`

  const events = sequenced([
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: first,
      text: 'start the build',
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId: first, runId },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: exec,
      item: { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: script },
    },
    { _tag: 'CellStarted', runId, cellId, toolCallId },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'Cell cell-1 is running.' },
    },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response-1'),
      item: { _tag: 'AssistantText', text: 'The build runs.' },
    },
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: second,
      text: 'check it',
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId: second, runId },
    {
      _tag: 'HistoryCompacted',
      runId,
      reason: 'Trigger',
      firstKept: 9,
      summary: 'summary',
      excerpts: [],
      dropped: 0,
    },
  ])

  const tail = [{ _tag: 'UserMessage', attachments: [], mentions: [], text: 'check it' }] as const

  const held = [
    { _tag: 'RunNote', text: 'summary' },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'start the build' },
  ] as const

  const execEntry = [
    {
      _tag: 'ModelResponse',
      responseId: exec,
      items: [{ _tag: 'ToolCall', toolCallId, name: 'exec', arguments: script }],
    },
    {
      _tag: 'ToolResult',
      toolCallId,
      outcome: { _tag: 'Completed', content: 'Cell cell-1 is running.' },
    },
  ] as const

  const readId = ToolCallId.make('call-read')
  const readCall = { _tag: 'ToolCall', toolCallId: readId, name: 'read', arguments: {} } as const
  const readResponse = ResponseId.make('response-read')
  const readOutcome = { _tag: 'Completed', content: 'contents' } as const

  const ended = sequenced([
    ...events,
    { _tag: 'CellEnded', runId, cellId, status: 'Completed' },
    { _tag: 'ItemCompleted', runId, responseId: readResponse, item: readCall },
    { _tag: 'ToolCallStarted', runId, toolCallId: readId },
    { _tag: 'ToolCallFinished', runId, toolCallId: readId, outcome: readOutcome },
    {
      _tag: 'ResponseEnded',
      runId,
      responseId: readResponse,
      model: 'stub',
      usage: { input: 1000, output: 10, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 8,
    },
  ])

  const readEntry = [
    { _tag: 'ModelResponse', responseId: readResponse, items: [readCall] },
    { _tag: 'ToolResult', toolCallId: readId, outcome: readOutcome },
  ] as const

  const waitId = ToolCallId.make('call-wait')

  const waitCall = {
    _tag: 'ToolCall',
    toolCallId: waitId,
    name: 'wait',
    arguments: { cell_id: cellId },
  } as const

  const waitResponse = ResponseId.make('response-2')

  const waitOutcome = { _tag: 'Completed', content: 'Script completed.' } as const

  const invalidId = ToolCallId.make('call-invalid')

  const invalidWait = sequenced([
    ...ended,
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response-invalid'),
      item: {
        ...waitCall,
        toolCallId: invalidId,
        arguments: { cell_id: cellId, yield_time_ms: -1 },
      },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId: invalidId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: invalidId,
      outcome: { _tag: 'Failed', message: 'Invalid arguments.' },
    },
  ])

  const collected = sequenced([
    ...ended,
    { _tag: 'ItemCompleted', runId, responseId: waitResponse, item: waitCall },
    { _tag: 'ToolCallStarted', runId, toolCallId: waitId },
    { _tag: 'ToolCallFinished', runId, toolCallId: waitId, outcome: waitOutcome },
  ])

  expect(contextMessages(modelContext(events))).toEqual([...held, ...execEntry, ...tail])
  expect(contextMessages(modelContext(invalidWait)).slice(0, 4)).toEqual([...held, ...execEntry])

  const lost = { _tag: 'CellOutputLost', runId, cellId, status: 'Completed' } as const

  expect(recoverCells(ended)).toEqual([lost])
  expect(recoverCells(collected)).toEqual([])

  expect(contextMessages(modelContext(sequenced([...ended, lost]))).slice(0, 3)).toEqual([
    ...held,
    ...tail,
  ])

  expect([estimatedTokens(ended), estimatedTokens(collected)]).toEqual([1037, 505])

  expect(contextMessages(modelContext(ended))).toEqual([
    ...held,
    ...execEntry,
    ...tail,
    ...readEntry,
  ])

  expect(contextMessages(modelContext(collected))).toEqual([
    ...held,
    ...tail,
    ...readEntry,
    { _tag: 'ModelResponse', responseId: waitResponse, items: [waitCall] },
    { _tag: 'ToolResult', toolCallId: waitId, outcome: waitOutcome },
  ])

  expect(contextMessages(modelContext(sequenced([...ended, { _tag: 'RunEnded', runId }])))).toEqual(
    [...held, ...tail, ...readEntry],
  )
})

test('keeps the first request when a category exceeds its limit', () => {
  const compaction = Option.getOrThrow(plan(sequenced(turns(0, 50, 0)), 'Overflow'))

  const requests = compaction.excerpts.flatMap(({ category, source }) =>
    category === 'Request' ? [source] : [],
  )

  expect(compaction.firstKept).toBe(150)
  expect(compaction.dropped).toBe(34)

  expect(requests).toEqual([
    1, 73, 77, 81, 85, 89, 93, 97, 101, 105, 109, 113, 117, 121, 125, 129, 133, 137, 141, 145,
  ])

  expect(compaction.summary).toContain('## User requests\n- [1] request 0\n')
})

test('reapplies the latest cut to release the input that an earlier run held', () => {
  const earlier = RunId.make('run-earlier')
  const first = InputId.make('input-0')
  const second = InputId.make('input-1')

  const events = sequenced([
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: first,
      text: answer(0, 3000),
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId: first, runId: earlier },
    {
      _tag: 'ItemCompleted',
      runId: earlier,
      responseId: ResponseId.make('response-0'),
      item: { _tag: 'AssistantText', text: 'done' },
    },
    {
      _tag: 'HistoryCompacted',
      runId: earlier,
      reason: 'Overflow',
      firstKept: 3,
      summary: 'summary',
      excerpts: [],
      dropped: 0,
    },
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: second,
      text: 'next request',
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId: second, runId },
  ])

  const compaction = plan(events, 'Overflow')

  expect(Option.map(compaction, ({ firstKept }) => firstKept)).toEqual(Option.some(3))

  const committed = Option.getOrThrow(compaction)

  expect(contextMessages(modelContext(sequenced([...events, committed])))).toEqual([
    { _tag: 'RunNote', text: committed.summary },
    {
      _tag: 'ModelResponse',
      responseId: ResponseId.make('response-0'),
      items: [{ _tag: 'AssistantText', text: 'done' }],
    },
    { _tag: 'UserMessage', attachments: [], mentions: [], text: 'next request' },
  ])
})

test('records the latest read and change of each file from completed calls', () => {
  const cellId = CellId.make('cell-1')
  const inputId = InputId.make('input-0')

  const call = (
    index: number,
    name: string,
    input: string,
    content: string,
  ): ReadonlyArray<ThreadEventData> => {
    const toolCallId = ToolCallId.make(`call-${index}`)

    return [
      {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make(`response-${index}`),
        item: { _tag: 'ToolCall', toolCallId, name, arguments: input },
      },
      { _tag: 'ToolCallStarted', runId, toolCallId },
      { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Completed', content } },
    ]
  }

  const nested = (
    line: number,
    name: string,
    input: string,
    outcome: Extract<ThreadEventData, { _tag: 'ToolCallFinished' }>['outcome'],
  ): ReadonlyArray<ThreadEventData> => {
    const toolCallId = ToolCallId.make(`nested-${line}`)

    return [
      {
        _tag: 'ToolCallStarted',
        runId,
        toolCallId,
        nested: { cellId, line, name, arguments: input },
      },
      { _tag: 'ToolCallFinished', runId, toolCallId, nested: { cellId, line }, outcome },
    ]
  }

  const compaction = Option.getOrThrow(
    plan(
      sequenced([
        {
          _tag: 'InputQueued',
          attachments: [],
          mentions: [],
          inputId,
          text: 'edit the config',
          delivery: 'Interrupt',
        },
        { _tag: 'InputAccepted', inputId, runId },
        ...call(0, 'read', 'config.ts', 'old contents'),
        ...nested(1, 'apply_patch', 'config.ts', { _tag: 'Completed', content: 'patched' }),
        ...nested(2, 'read', 'missing.ts', { _tag: 'Failed', message: 'File not found.' }),
        ...call(1, 'exec', 'script', 'cell output'),
        ...call(2, 'read', 'config.ts', 'new contents'),
        {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('response-3'),
          item: { _tag: 'AssistantText', text: answer(3, 2000) },
        },
      ]),
      'Overflow',
    ),
  )

  expect(compaction.firstKept).toBe(16)

  expect(compaction.excerpts.filter(({ category }) => category !== 'Request')).toEqual([
    { category: 'Result', source: 5, text: 'read: completed' },
    { category: 'File', source: 7, text: 'changed: "config.ts"' },
    { category: 'Result', source: 12, text: 'exec: completed' },
    { category: 'Result', source: 15, text: 'read: completed' },
    { category: 'File', source: 15, text: 'read: "config.ts"' },
  ])

  expect(compaction.summary).toContain(
    '## File operations of completed tool calls\n- [7] changed: "config.ts"\n- [15] read: "config.ts"\n',
  )
})

test('limits the summary to the size of the entries that it replaces', () => {
  const cellId = CellId.make('cell-1')
  const exec = ToolCallId.make('call-exec')
  const inputId = InputId.make('input-0')

  const reads = Array.from({ length: 32 }, (_, line): ReadonlyArray<ThreadEventData> => {
    const toolCallId = ToolCallId.make(`nested-${line}`)

    return [
      {
        _tag: 'ToolCallStarted',
        runId,
        toolCallId,
        nested: {
          cellId,
          line,
          name: 'read',
          arguments: `src/${'d'.repeat(70)}/module-${line}.ts`,
        },
      },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId,
        nested: { cellId, line },
        outcome: { _tag: 'Completed', content: 'contents' },
      },
    ]
  }).flat()

  const compaction = plan(
    sequenced([
      {
        _tag: 'InputQueued',
        attachments: [],
        mentions: [],
        inputId,
        text: 'count the modules',
        delivery: 'Interrupt',
      },
      { _tag: 'InputAccepted', inputId, runId },
      {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make('response-0'),
        item: {
          _tag: 'ToolCall',
          toolCallId: exec,
          name: 'exec',
          arguments: `count(${'z'.repeat(600)})`,
        },
      },
      { _tag: 'ToolCallStarted', runId, toolCallId: exec },
      ...reads,
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: exec,
        outcome: { _tag: 'Completed', content: '32' },
      },
      {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make('response-1'),
        item: { _tag: 'AssistantText', text: answer(1, 4000) },
      },
    ]),
    'Overflow',
  )

  expect(Option.map(compaction, ({ firstKept }) => firstKept)).toEqual(Option.some(70))
})

test('reserves extra generation headroom only when the adaptive trigger is enabled', () => {
  const earlier = turns(0, 7, 1600)

  const measured = (input: number, output: number) =>
    sequenced([...earlier, ...turn(7, 1600, { input, output, cacheRead: 0, cacheWrite: 0 })])

  expect(Option.isSome(plan(measured(3600, 3100), 'Trigger', 10_000))).toBe(false)
  expect(Option.isSome(plan(measured(3600, 3100), 'Trigger', 10_000, false, true))).toBe(true)
  expect(Option.isSome(plan(measured(6600, 100), 'Trigger', 10_000, false, true))).toBe(false)
  expect(Option.isSome(plan(measured(6600, 100), 'Trigger', 10_000))).toBe(false)
})

const generatedBy = (model: string) =>
  sequenced([
    ...turns(0, 7, 3400),
    ...turn(7, 3400, { input: 3600, output: 3100, cacheRead: 0, cacheWrite: 0 }).map((event) =>
      event._tag === 'ResponseEnded' ? { ...event, model } : event,
    ),
  ])

test('a large generation of another model leaves the adaptive trigger of the current one alone', () => {
  const cuts = (model: string, adaptive: boolean) =>
    Option.isSome(plan(generatedBy(model), 'Trigger', 10_000, false, adaptive))

  expect(estimatedTokens(generatedBy('previous'))).toBeGreaterThan(6125)
  expect(cuts('previous', false)).toBe(false)
  expect(cuts('previous', true)).toBe(false)
  expect(cuts('stub', false)).toBe(false)
  expect(cuts('stub', true)).toBe(true)
})
