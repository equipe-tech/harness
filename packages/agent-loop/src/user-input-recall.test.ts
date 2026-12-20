import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import { Result } from 'effect'

import { sequenced } from './thread-events.test-utils.ts'
import { recallEvents } from './thread-recall.ts'

const runId = RunId.make('shipment')

const queued = (id: string, text: string) => ({
  _tag: 'InputQueued' as const,
  inputId: InputId.make(id),
  text,
  attachments: [],
  mentions: [],
  delivery: 'FollowUp' as const,
})

const accepted = (id: string) => ({
  _tag: 'InputAccepted' as const,
  inputId: InputId.make(id),
  runId,
})

const history = sequenced([
  queued('original', 'Crate 🌲 37'),
  accepted('original'),
  {
    _tag: 'ItemCompleted',
    responseId: ResponseId.make('reply'),
    runId,
    item: { _tag: 'AssistantText', text: 'Crate 37' },
  },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: ToolCallId.make('read'),
    outcome: { _tag: 'Completed', content: 'Crate 99' },
  },
  { ...queued('automatic', 'continue'), continuation: true },
  accepted('automatic'),
  queued('other', 'Record the route'),
  accepted('other'),
  queued('change', 'CRATE 52'),
  accepted('change'),
  queued('pending', 'Crate 10'),
])

test('returns matching user corrections in order without echoes, continuations or pending input', () => {
  expect(recallEvents(history, { userQuery: 'crate continue' })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'user input', text: 'Crate 🌲 37' },
          { sequence: 9, label: 'user input', text: 'CRATE 52' },
        ],
      }),
    ),
  )
})

test('keeps the input filter and original end when continuing within a matching message', () => {
  const next = { sequence: 1, through: 11, offset: 9, limit: 9, userQuery: 'crate', asOf: 11 }

  expect(recallEvents(history, { userQuery: 'crate', limit: 9 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [{ sequence: 1, label: 'user input', text: 'Crate 🌲 3' }],
        next,
      }),
    ),
  )

  const extended = sequenced([
    ...history,
    accepted('pending'),
    queued('later', 'Crate 20'),
    accepted('later'),
  ])

  expect(recallEvents(extended, next)).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'user input', text: '7' },
          { sequence: 9, label: 'user input', text: 'CRATE 52' },
        ],
      }),
    ),
  )
})

test('includes one following human message per match even when it omits the search term', () => {
  const inputs = sequenced([
    ...history,
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId: ToolCallId.make('ask'),
      inputId: InputId.make('answer'),
      text: 'Final count?',
      reply: { _tag: 'Answered', answers: [{ choices: ['84'] }] },
    },
    queued('unrelated', 'Separate order'),
    accepted('unrelated'),
  ])

  expect(recallEvents(inputs, { userQuery: 'crate route', includeFollowing: true })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'user input', text: 'Crate 🌲 37' },
          { sequence: 7, label: 'user input', text: 'Record the route' },
          { sequence: 9, label: 'user input', text: 'CRATE 52' },
          { sequence: 12, label: 'user answer', text: '84' },
        ],
      }),
    ),
  )
})

test('includes a correction accepted after the range ends only when the snapshot covers it', () => {
  const inputs = sequenced([
    queued('shipment', 'Order X'),
    accepted('shipment'),
    queued('edit', 'Use 84'),
    accepted('edit'),
  ])

  const search = { userQuery: 'order', includeFollowing: true, through: 3 }
  const original = { sequence: 1, label: 'user input', text: 'Order X' }

  expect(recallEvents(inputs, { ...search, asOf: 3 })).toEqual(
    Result.succeed(JSON.stringify({ events: [original] })),
  )

  expect(recallEvents(inputs, { ...search, asOf: 4 })).toEqual(
    Result.succeed(
      JSON.stringify({ events: [original, { sequence: 3, label: 'user input', text: 'Use 84' }] }),
    ),
  )
})

test('paginates within a following correction without extending the match to a third input', () => {
  const inputs = sequenced([
    queued('shipment', 'Order X'),
    accepted('shipment'),
    queued('edit', 'Use 🌲 84'),
    accepted('edit'),
    queued('unrelated', 'Other'),
    accepted('unrelated'),
  ])

  const next = {
    sequence: 3,
    through: 6,
    offset: 5,
    limit: 12,
    userQuery: 'order',
    includeFollowing: true,
    asOf: 6,
  }

  expect(recallEvents(inputs, { userQuery: 'order', includeFollowing: true, limit: 12 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'user input', text: 'Order X' },
          { sequence: 3, label: 'user input', text: 'Use 🌲' },
        ],
        next,
      }),
    ),
  )

  expect(recallEvents(inputs, next)).toEqual(
    Result.succeed(JSON.stringify({ events: [{ sequence: 3, label: 'user input', text: ' 84' }] })),
  )
})

test('resumes a correction across skipped messages even after a pending message is accepted', () => {
  const inputs = [
    queued('job', 'Project Y'),
    accepted('job'),
    queued('pending', 'Other project'),
    { ...queued('automatic', 'continue'), continuation: true as const },
    accepted('automatic'),
    {
      _tag: 'QuestionAnswered' as const,
      inputId: InputId.make('closed'),
      runId,
      toolCallId: ToolCallId.make('ask'),
      text: 'dismissed',
      reply: { _tag: 'Dismissed' as const },
    },
    queued('message:worker', 'Suggestion'),
    accepted('message:worker'),
    queued('edit', 'Make it 71'),
    accepted('edit'),
  ]

  const next = {
    sequence: 9,
    through: 10,
    offset: 0,
    limit: 9,
    userQuery: 'Y',
    includeFollowing: true,
    asOf: 10,
  }

  expect(
    recallEvents(sequenced(inputs), { userQuery: 'Y', includeFollowing: true, limit: 9 }),
  ).toEqual(
    Result.succeed(
      JSON.stringify({ events: [{ sequence: 1, label: 'user input', text: 'Project Y' }], next }),
    ),
  )

  expect(recallEvents(sequenced([...inputs, accepted('pending')]), next)).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [{ sequence: 9, label: 'user input', text: 'Make it 7' }],
        next: { ...next, offset: 9 },
      }),
    ),
  )
})

test('rejects ambiguous or empty user searches', () => {
  expect(recallEvents(history, { userQuery: '!!!' })._tag).toBe('Failure')
  expect(recallEvents(history, { userQuery: 'crate', query: 'route' })._tag).toBe('Failure')
  expect(recallEvents(history, { userQuery: 'crate', page: 1 })._tag).toBe('Failure')
  expect(recallEvents(history, { query: 'crate', includeFollowing: true })._tag).toBe('Failure')
  expect(recallEvents(history, { sequence: 1, includeFollowing: true })._tag).toBe('Failure')
})

test('excludes coordinator tasks, follow-ups and answers from user messages in a worker', () => {
  const worker = sequenced([
    queued('task:delegate', 'Crate 14'),
    accepted('task:delegate'),
    queued('message:follow', 'Crate 22'),
    accepted('message:follow'),
    queued('person', 'Crate 37'),
    accepted('person'),
    {
      _tag: 'QuestionAnswered',
      inputId: InputId.make('message:reply'),
      toolCallId: ToolCallId.make('ask'),
      runId,
      text: 'Crate 39',
    },
  ])

  expect(recallEvents(worker, { userQuery: 'crate' })).toEqual(
    Result.succeed(
      JSON.stringify({ events: [{ sequence: 5, label: 'user input', text: 'Crate 37' }] }),
    ),
  )
})

test('reads the user answer at its own sequence without the question, echo or dismissal', () => {
  const toolCallId = ToolCallId.make('ask')

  const answers = sequenced([
    queued('original', 'Crate 37'),
    accepted('original'),
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId,
      inputId: InputId.make('free'),
      text: 'Crate 52',
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'Crate 52' },
    },
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId: ToolCallId.make('form'),
      inputId: InputId.make('choice'),
      text: 'Crate size?\nChosen: "Large"\nOwn answer: "Crate 91"',
      reply: { _tag: 'Answered', answers: [{ choices: ['Large'], text: 'Crate 91' }] },
    },
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId: ToolCallId.make('dismiss'),
      inputId: InputId.make('dismissed'),
      text: 'The user dismissed the question without answering.',
      reply: { _tag: 'Dismissed' },
    },
  ])

  expect(recallEvents(answers, { sequence: 5 })).toEqual(
    Result.succeed('[5] user answer\nCharacters 0-15 of 15. End of the event.\n\nLarge, Crate 91'),
  )

  expect(recallEvents(answers, { sequence: 6 })._tag).toBe('Failure')

  expect(recallEvents(answers, { userQuery: 'crate dismissed' })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'user input', text: 'Crate 37' },
          { sequence: 3, label: 'user answer', text: 'Crate 52' },
          { sequence: 5, label: 'user answer', text: 'Large, Crate 91' },
        ],
      }),
    ),
  )
})

test('keeps tool evidence between a topic and its correction across a page boundary', () => {
  const next = { sequence: 4, through: 11, offset: 0, limit: 10, topic: 'crate', asOf: 11 }

  expect(recallEvents(history, { topic: 'crate', limit: 10 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [{ sequence: 1, label: 'user input', text: 'Crate 🌲 37' }],
        next,
      }),
    ),
  )

  const extended = sequenced([
    ...history,
    accepted('pending'),
    queued('late', 'Crate 59'),
    accepted('late'),
  ])

  expect(recallEvents(extended, { ...next, limit: 100 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 4, label: 'tool result of tool', text: 'Outcome: completed\n\nCrate 99' },
          { sequence: 7, label: 'user input', text: 'Record the route', following: true },
          { sequence: 9, label: 'user input', text: 'CRATE 52' },
        ],
      }),
    ),
  )
})

test('keeps the latest revision in a topic overview despite a long note and similar names', () => {
  const history = sequenced([
    queued('name', 'Dália 7'),
    accepted('name'),
    queued('note', 'same order ' + 'x'.repeat(5000)),
    accepted('note'),
    queued('follow', 'Count still open'),
    accepted('follow'),
    queued('near', 'Dálias 10'),
    accepted('near'),
    queued('revision', 'DÁLIA 15'),
    accepted('revision'),
  ])

  const page = Result.getOrThrow(recallEvents(history, { topic: 'dália' }))

  expect(page).toContain('Dália 7')
  expect(page).toContain('same order')
  expect(page).toContain('DÁLIA 15')
  expect(page).not.toContain('Dálias 10')
})

test('includes two adjacent edits and can resume on the second after an input is accepted', () => {
  const base = [
    queued('plan', 'Vase 64'),
    accepted('plan'),
    queued('pending', 'Other'),
    queued('version', '45'),
    accepted('version'),
    queued('revision', '46'),
    accepted('revision'),
    queued('unrelated', 'Vases 21'),
    accepted('unrelated'),
  ]

  const next = { sequence: 6, through: 9, offset: 0, limit: 9, topic: 'vase', asOf: 9 }

  expect(recallEvents(sequenced(base), { topic: 'vase', limit: 9 })).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 1, label: 'user input', text: 'Vase 64' },
          { sequence: 4, label: 'user input', text: '45', following: true },
        ],
        next,
      }),
    ),
  )

  expect(recallEvents(sequenced([...base, accepted('pending')]), next)).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [{ sequence: 6, label: 'user input', text: '46', following: true }],
      }),
    ),
  )
})

test('resumes the missing middle without duplicates or later approvals', () => {
  const rows = [
    ...Array.from({ length: 3 }, (_, i) => [
      queued(String(i), 'Hall ' + i),
      accepted(String(i)),
    ]).flat(),
    queued('edit', 'Hall 26'),
    accepted('edit'),
    queued('waiting', 'Hall 17'),
    queued('confirm', 'Use 28'),
    accepted('confirm'),
    ...Array.from({ length: 45 }, (_, i) => [
      queued('later' + i, 'Hall inspection ' + i),
      accepted('later' + i),
    ]).flat(),
  ]

  const initial = Result.getOrThrow(recallEvents(sequenced(rows), { topic: 'Hall' }))
  const next = { topic: 'Hall', sequence: 7, through: 10, asOf: 101 }

  expect(initial).toContain('"omitted":2')
  expect(initial).toContain(JSON.stringify(next))
  expect(initial).toContain('Hall 2')
  expect(initial).toContain('Hall inspection 0')
  expect(initial).not.toContain('Hall 26')

  expect(recallEvents(sequenced([...rows, accepted('waiting')]), next)).toEqual(
    Result.succeed(
      JSON.stringify({
        events: [
          { sequence: 7, label: 'user input', text: 'Hall 26' },
          { sequence: 10, label: 'user input', text: 'Use 28', following: true },
        ],
      }),
    ),
  )
})

test('reads the full omitted correction across the default topic page boundary', () => {
  const history = sequenced([
    queued('a', 'Depot A'),
    accepted('a'),
    queued('b', 'Depot B'),
    accepted('b'),
    queued('c', 'Depot C'),
    accepted('c'),
    queued('edit', '🌲'.repeat(4000) + 'Use dock 47'),
    accepted('edit'),
    ...Array.from({ length: 45 }, (_, i) => [
      queued('later' + i, 'Depot inspection ' + i),
      accepted('later' + i),
    ]).flat(),
  ])

  const overview = Result.getOrThrow(recallEvents(history, { topic: 'Depot' }))
  const gap = { topic: 'Depot', sequence: 7, through: 7, asOf: 98 }
  const item = { sequence: 7, label: 'user input', text: '🌲'.repeat(4000), following: true }
  const next = { sequence: 7, through: 7, offset: 4000, limit: 4000, topic: 'Depot', asOf: 98 }

  expect(overview).toContain(JSON.stringify(gap))

  expect(recallEvents(history, gap)).toEqual(
    Result.succeed(JSON.stringify({ events: [item], next })),
  )

  expect(recallEvents(history, next)).toEqual(
    Result.succeed(JSON.stringify({ events: [{ ...item, text: 'Use dock 47' }] })),
  )
})
