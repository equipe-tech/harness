import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Option, Result } from 'effect'

import { planCompaction } from './history-compaction.ts'
import { sequenced } from './thread-events.test-utils.ts'
import { recallEvents } from './thread-recall.ts'

const runId = RunId.make('run')
const cellId = CellId.make('cell-1')

const input = (index: number, text: string): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make(`input-${index}`)

  return [
    { _tag: 'InputQueued', attachments: [], mentions: [], inputId, text, delivery: 'Interrupt' },
    { _tag: 'InputAccepted', inputId, runId },
  ]
}

const call = (
  index: number,
  name: string,
  args: string,
  outcome: Extract<ThreadEventData, { _tag: 'ToolCallFinished' }>['outcome'],
): ReadonlyArray<ThreadEventData> => {
  const toolCallId = ToolCallId.make(`call-${index}`)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make(`response-${index}`),
      item: { _tag: 'ToolCall', toolCallId, name, arguments: args },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome },
  ]
}

const text = (index: number, value: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: ResponseId.make(`response-${index}`),
  item: { _tag: 'AssistantText', text: value },
})

const recallCell = CellId.make('cell-2')
const recallOwner = ToolCallId.make('call-9')
const nestedRecall = ToolCallId.make('nested-1')

const recallInCell: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'ItemCompleted',
    runId,
    responseId: ResponseId.make('response-9'),
    item: { _tag: 'ToolCall', toolCallId: recallOwner, name: 'exec', arguments: 'recall()' },
  },
  { _tag: 'ToolCallStarted', runId, toolCallId: recallOwner },
  { _tag: 'CellStarted', runId, cellId: recallCell, toolCallId: recallOwner },
  {
    _tag: 'ToolCallStarted',
    runId,
    toolCallId: nestedRecall,
    nested: { cellId: recallCell, line: 1, name: 'recall', arguments: { query: 'parser' } },
  },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: nestedRecall,
    nested: { cellId: recallCell, line: 1 },
    outcome: { _tag: 'Completed', content: 'parser parser.ts in a cell' },
  },
  { _tag: 'CellEnded', runId, cellId: recallCell, status: 'Completed' },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: recallOwner,
    outcome: { _tag: 'Completed', content: 'Script completed.\nparser parser.ts in a cell' },
  },
]

const events = sequenced([
  ...input(0, 'Fix the parser in parser.ts'),
  ...call(0, 'read', 'parser.ts', { _tag: 'Completed', content: 'export const parser = 1' }),
  ...call(1, 'recall', 'parser', { _tag: 'Completed', content: 'parser parser parser.ts' }),
  ...recallInCell,
  ...call(2, 'read', 'missing.ts', { _tag: 'Failed', message: 'File not found.' }),
  { _tag: 'CellStarted', runId, cellId, toolCallId: ToolCallId.make('call-2') },
  { _tag: 'CellEnded', runId, cellId, status: 'InterruptedByRestart' },
  text(3, 'The parser reads tokens.'),
  { _tag: 'RunCancelled', runId },
  ...input(1, 'continue'),
  text(4, `closing ${'x'.repeat(4000)}`),
])

test('ranks events by matched keywords, then by recency, without recall results', () => {
  expect(recallEvents(events, { query: 'parser parser.ts' })).toEqual(
    Result.succeed(
      [
        'Page 1/1. Matching events: 3.',
        'Snippets are parts of stored events. Pass a sequence to read the full text.',
        '[5] tool result of read\nArguments:\nparser.ts\n\nOutcome: completed\n\nexport const parser = 1',
        '[1] user input\nFix the parser in parser.ts',
        '[21] assistant text\nThe parser reads tokens.',
      ].join('\n\n'),
    ),
  )
})

test('reads one event in slices and reports the next offset', () => {
  expect(recallEvents(events, { sequence: 25, offset: 4000, limit: 5 })).toEqual(
    Result.succeed(
      '[25] assistant text\nCharacters 4000-4005 of 4008. Continue with offset 4005.\n\nxxxxx',
    ),
  )

  expect(recallEvents(events, { sequence: 25, offset: 4005 })).toEqual(
    Result.succeed('[25] assistant text\nCharacters 4005-4008 of 4008. End of the event.\n\nxxx'),
  )
})

test('reads an inclusive interval in order without replaying recall results or queued input', () => {
  const history = sequenced([
    ...input(1, 'original'),
    ...recallInCell,
    ...input(2, 'correction'),
    ...input(3, 'pending').slice(0, 1),
    text(4, 'done'),
    text(5, 'outside'),
  ])

  expect(recallEvents(history, { sequence: 2, through: 13 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 10, label: 'user input', text: 'correction' },
          { sequence: 13, label: 'assistant text', text: 'done' },
        ],
      }),
    ),
  )

  expect(recallEvents(history, { sequence: 2, through: 9 })).toEqual(
    Result.succeed('{"events":[]}'),
  )
})

test('resumes an interval inside a Unicode event and at the next readable event', () => {
  const history = sequenced([text(1, 'a🦕b'), ...input(2, 'xy'), text(3, 'end')])

  expect(recallEvents(history, { sequence: 1, through: 4, limit: 2 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [{ sequence: 1, label: 'assistant text', text: 'a🦕' }],
        next: { sequence: 1, through: 4, offset: 2, limit: 2, asOf: 4 },
      }),
    ),
  )

  expect(recallEvents(history, { sequence: 1, through: 4, offset: 2, limit: 3 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'assistant text', text: 'b' },
          { sequence: 2, label: 'user input', text: 'xy' },
        ],
        next: { sequence: 4, through: 4, offset: 0, limit: 3, asOf: 4 },
      }),
    ),
  )

  expect(recallEvents(history, { sequence: 4, through: 4, limit: 3 })).toEqual(
    Result.succeed('{"events":[{"sequence":4,"label":"assistant text","text":"end"}]}'),
  )
})

test('bounds the labels for short events and resumes at the next readable sequence', () => {
  const history = sequenced([
    ...Array.from({ length: 32 }, (_, index) => text(index, 'a')),
    text(32, ' '),
    text(33, 'last'),
  ])

  const page = Result.getOrThrow(recallEvents(history, { sequence: 1, through: 34 }))

  expect(page.match(/"label"/gu)).toHaveLength(32)
  expect(page).toEndWith('"next":{"sequence":34,"through":34,"offset":0,"limit":4000,"asOf":34}}')

  expect(recallEvents(history, { sequence: 34, through: 34 })).toEqual(
    Result.succeed('{"events":[{"sequence":34,"label":"assistant text","text":"last"}]}'),
  )
})

test('keeps later acceptances out of a range cursor without hiding an accepted input at its upper bound', () => {
  const pending = input(2, 'pending')
  const stored = [text(1, 'abc'), ...pending.slice(0, 1), ...input(3, 'confirmed')]
  const next = { sequence: 1, through: 3, offset: 2, limit: 2, asOf: 4 }

  expect(recallEvents(sequenced(stored), { sequence: 1, through: 3, limit: 2 })).toEqual(
    Result.succeed(
      JSON.stringify({ events: [{ sequence: 1, label: 'assistant text', text: 'ab' }], next }),
    ),
  )

  expect(recallEvents(sequenced([...stored, ...pending.slice(1)]), next)).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'assistant text', text: 'c' },
          { sequence: 3, label: 'user input', text: 'c' },
        ],
        next: { sequence: 3, through: 3, offset: 1, limit: 2, asOf: 4 },
      }),
    ),
  )
})

test('rejects an invalid range or a cursor that no longer points to readable text', () => {
  const failures = [
    recallEvents(events, { through: 5 }),
    recallEvents(events, { query: 'parser', through: 5 }),
    recallEvents(events, { sequence: 5, through: 1 }),
    recallEvents(events, { sequence: 1, through: 5, page: 1 }),
    recallEvents(events, { sequence: 2, through: 5, offset: 1 }),
    recallEvents(events, { sequence: 1, through: 5, offset: 100 }),
    recallEvents(events, { sequence: 1, page: 2 }),
    recallEvents(events, { query: 'parser', asOf: 3 }),
    recallEvents(events, { sequence: 1, asOf: 3 }),
  ]

  expect(failures.map((result) => result._tag)).toEqual(Array.from({ length: 9 }, () => 'Failure'))
})

test('keeps whole words and whole characters in search and slices', () => {
  const unicode = sequenced([
    text(0, `${'İ'.repeat(200)} plover`),
    text(1, 'कमल'),
    text(2, '🦕 dino'),
  ])

  expect(recallEvents(unicode, { query: 'plover' })).toEqual(
    Result.succeed(
      [
        'Page 1/1. Matching events: 1.',
        'Snippets are parts of stored events. Pass a sequence to read the full text.',
        `[1] assistant text\n${'İ'.repeat(159)} plover`,
      ].join('\n\n'),
    ),
  )

  expect(recallEvents(unicode, { query: 'किताब' })).toEqual(
    Result.succeed('No matching events in this thread.'),
  )

  expect(recallEvents(unicode, { sequence: 3, limit: 1 })).toEqual(
    Result.succeed('[3] assistant text\nCharacters 0-1 of 6. Continue with offset 1.\n\n🦕'),
  )
})

test('rejects a request that recall cannot answer', () => {
  const failures = [
    recallEvents(events, {}),
    recallEvents(events, { query: 'parser', sequence: 1 }),
    recallEvents(events, { query: 'parser', offset: 10 }),
    recallEvents(events, { query: 'parser', page: 2 }),
    recallEvents(events, { query: '???' }),
    recallEvents(events, { sequence: 2 }),
    recallEvents(events, { sequence: 1, offset: 27 }),
  ]

  expect(failures.map((result) => result._tag)).toEqual(Array.from({ length: 7 }, () => 'Failure'))

  expect(recallEvents(events, { query: 'absent' })).toEqual(
    Result.succeed('No matching events in this thread.'),
  )
})

test('leaves out input that no run accepted', () => {
  const queued = sequenced([
    ...input(0, 'first parser task'),
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [],
      inputId: InputId.make('input-later'),
      text: 'later parser task',
      delivery: 'FollowUp',
    },
  ])

  expect(recallEvents(queued, { query: 'parser' })).toEqual(
    Result.succeed(
      [
        'Page 1/1. Matching events: 1.',
        'Snippets are parts of stored events. Pass a sequence to read the full text.',
        '[1] user input\nfirst parser task',
      ].join('\n\n'),
    ),
  )
})

test('reads the worker thread ID of a mention in the recalled input', () => {
  const inputId = InputId.make('mentioned')

  const mentioned = sequenced([
    {
      _tag: 'InputQueued',
      attachments: [],
      mentions: [
        { start: 4, end: 10, target: { _tag: 'Worker', thread: ThreadId.make('worker-1') } },
      ],
      inputId,
      text: 'Ask @Quote',
      delivery: 'Interrupt',
    },
    { _tag: 'InputAccepted', inputId, runId },
  ])

  expect(recallEvents(mentioned, { sequence: 1 })).toEqual(
    Result.succeed(
      [
        '[1] user input',
        'Characters 0-93 of 93. End of the event.',
        '',
        'Ask @Quote',
        '',
        '["@Quote" is your worker worker-1. Call message_worker with this ID to reach it.]',
      ].join('\n'),
    ),
  )
})

test('leaves out each cell observation that follows a recall call of the cell', () => {
  const observedCell = CellId.make('cell-3')
  const exec = ToolCallId.make('call-exec')
  const wait = ToolCallId.make('call-wait')
  const recall = ToolCallId.make('nested-recall')

  const observed = sequenced([
    ...input(0, 'build it'),
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response-exec'),
      item: { _tag: 'ToolCall', toolCallId: exec, name: 'exec', arguments: 'build()' },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId: exec },
    { _tag: 'CellStarted', runId, cellId: observedCell, toolCallId: exec },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: exec,
      outcome: { _tag: 'Completed', content: 'Script running with cell ID cell-3' },
    },
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId: recall,
      nested: { cellId: observedCell, line: 2, name: 'recall', arguments: { query: 'secret' } },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: recall,
      nested: { cellId: observedCell, line: 2 },
      outcome: { _tag: 'Completed', content: 'plover' },
    },
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response-wait'),
      item: { _tag: 'ToolCall', toolCallId: wait, name: 'wait', arguments: { cell_id: 'cell-3' } },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId: wait },
    { _tag: 'CellEnded', runId, cellId: observedCell, status: 'Completed' },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: wait,
      outcome: { _tag: 'Completed', content: 'Script completed.\nplover' },
    },
  ])

  expect(recallEvents(observed, { sequence: 6 })._tag).toBe('Success')
  expect(recallEvents(observed, { sequence: 12 })._tag).toBe('Failure')

  expect(recallEvents(observed, { query: 'plover' })).toEqual(
    Result.succeed('No matching events in this thread.'),
  )
})

test('returns the event of every excerpt in a compiled summary', () => {
  const compaction = Option.getOrThrow(
    planCompaction({
      events,
      runId,
      model: { id: 'stub', imageInput: false, contextWindow: 1000 },
      systemPrompt: 'prompt',
      tools: [],
      fileOperations: ({ name, arguments: path }) =>
        name === 'read' && typeof path === 'string' ? [{ operation: 'Read', path }] : [],
      reason: 'Overflow',
    }),
  )

  expect(compaction.excerpts.map(({ category, source }) => [category, source])).toEqual([
    ['Request', 1],
    ['Result', 5],
    ['File', 5],
    ['Failure', 18],
    ['RunNote', 20],
    ['AssistantText', 21],
    ['RunNote', 22],
    ['Request', 23],
  ])

  expect(
    compaction.excerpts.map(({ source }) => recallEvents(events, { sequence: source })._tag),
  ).toEqual(Array.from({ length: 8 }, () => 'Success'))
})

test('returns the nested result that a file excerpt names', () => {
  const patchCell = CellId.make('cell-4')
  const exec = ToolCallId.make('call-patch')
  const patch = ToolCallId.make('nested-patch')

  const edited = sequenced([
    ...input(0, 'edit the config'),
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response-patch'),
      item: { _tag: 'ToolCall', toolCallId: exec, name: 'exec', arguments: 'patch()' },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId: exec },
    { _tag: 'CellStarted', runId, cellId: patchCell, toolCallId: exec },
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId: patch,
      nested: { cellId: patchCell, line: 1, name: 'apply_patch', arguments: 'config.ts' },
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: patch,
      nested: { cellId: patchCell, line: 1 },
      outcome: { _tag: 'Completed', content: 'patched' },
    },
    { _tag: 'CellEnded', runId, cellId: patchCell, status: 'Completed' },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: exec,
      outcome: { _tag: 'Completed', content: `Script completed.\n${'y'.repeat(2000)}` },
    },
    text(5, `closing ${'x'.repeat(3000)}`),
  ])

  const compaction = Option.getOrThrow(
    planCompaction({
      events: edited,
      runId,
      model: { id: 'stub', imageInput: false, contextWindow: 1000 },
      systemPrompt: 'prompt',
      tools: [],
      fileOperations: ({ name, arguments: path }) =>
        name === 'apply_patch' && typeof path === 'string' ? [{ operation: 'Changed', path }] : [],
      reason: 'Overflow',
    }),
  )

  expect(compaction.excerpts.filter(({ category }) => category === 'File')).toEqual([
    { category: 'File', source: 7, text: 'changed: "config.ts"' },
  ])

  expect(recallEvents(edited, { sequence: 7 })).toEqual(
    Result.succeed(
      [
        '[7] tool result of apply_patch',
        'Characters 0-49 of 49. End of the event.',
        '',
        'Arguments:\nconfig.ts\n\nOutcome: completed\n\npatched',
      ].join('\n'),
    ),
  )
})

test('continues the ranking on the next page without gaps or repeats', () => {
  const ranked = sequenced([
    text(0, 'alpha beta one'),
    text(1, 'alpha two'),
    text(2, 'beta three'),
    text(3, 'alpha beta four'),
    text(4, 'alpha five'),
    text(5, 'beta six'),
    text(6, 'alpha seven'),
  ])

  const sequences = (page: number) =>
    Result.map(recallEvents(ranked, { query: 'alpha beta', page }), (result) =>
      Array.from(result.matchAll(/^\[(\d+)\]/gm), ([, sequence]) => Number(sequence)),
    )

  expect(sequences(1)).toEqual(Result.succeed([4, 1, 7, 6, 5]))
  expect(sequences(2)).toEqual(Result.succeed([3, 2]))
})
