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
