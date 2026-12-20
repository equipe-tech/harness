import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber } from 'effect'

import { sequenced } from './thread-events.test-utils.ts'
import { makeThreadLog } from './thread-log.ts'

const runId = RunId.make('delivery')
const primary = ThreadId.make('delivery')
const other = ThreadId.make('billing')

const queued = (name: string, text: string) => ({
  _tag: 'InputQueued' as const,
  inputId: InputId.make(name),
  delivery: 'FollowUp' as const,
  text,
  attachments: [],
  mentions: [],
})

const accept = (name: string) => ({
  _tag: 'InputAccepted' as const,
  inputId: InputId.make(name),
  runId,
})

const initial = [queued('a', 'Café central'), accept('a'), queued('b', 'Café sul')]
const search = { search: 'cafe' }

test('indexes newly accepted messages and drops replaced, removed and foreign content', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* makeThreadLog
        const complete = sequenced([...initial, accept('b')])
        const moved = sequenced([...initial.slice(0, 2), queued('b', 'Florista'), accept('b')])

        return [
          yield* read(primary, sequenced(initial), search),
          yield* read(primary, complete, search),
          yield* read(primary, moved, search),
          yield* read(primary, sequenced([]), search),
          yield* read(other, sequenced([queued('c', 'Café norte'), accept('c')]), search),
          yield* read(primary, complete, { ...search, from: 2, through: 3 }),
        ]
      }),
    ),
  )

  expect(result.map((row) => row.events.map((event) => event.text))).toEqual([
    ['Café central'],
    ['Café sul', 'Café central'],
    ['Café central'],
    [],
    ['Café norte'],
    ['Café sul'],
  ])
})

test('filters the log by source and returns only eligible text in its inventory and matches', async () => {
  const toolCallId = ToolCallId.make('own')

  const history = sequenced([
    ...initial,
    {
      _tag: 'ItemCompleted',
      responseId: ResponseId.make('a'),
      runId,
      item: { _tag: 'ToolCall', name: 'recall', toolCallId, arguments: { query: 'Café' } },
    },
    {
      _tag: 'ToolCallFinished',
      toolCallId,
      runId,
      outcome: { _tag: 'Completed', content: 'Café echo' },
    },
    {
      _tag: 'ItemCompleted',
      responseId: ResponseId.make('b'),
      runId,
      item: { _tag: 'AssistantText', text: 'Café pending' },
    },
    {
      _tag: 'ToolCallFinished',
      toolCallId: ToolCallId.make('receipt'),
      runId,
      outcome: { _tag: 'Completed', content: 'Café delivered' },
    },
    {
      _tag: 'QuestionAnswered',
      toolCallId: ToolCallId.make('ask'),
      runId,
      inputId: InputId.make('choice'),
      text: 'old suggestion',
      reply: { _tag: 'Answered', answers: [{ choices: ['Café west'] }] },
    },
    queued('task:worker', 'Café nested'),
    accept('task:worker'),
  ])

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* makeThreadLog

        return [
          yield* read(primary, history, { limit: 1 }),
          yield* read(primary, history, { search: 'cafe', source: 'tool' }),
          yield* read(primary, history, { search: 'cafe', source: 'user' }),
          yield* read(primary, history, { search: 'cafe', source: 'assistant' }),
        ] as const
      }),
    ),
  )

  expect(result[0]).toEqual({
    counts: { user: 2, assistant: 1, tool: 1 },
    events: [{ sequence: 8, label: 'user answer', recordedAt: null, text: 'Café west' }],
    more: true,
  })

  expect(result[1].events.map((entry) => entry.sequence)).toEqual([7])
  expect(result[2].events.map((entry) => entry.sequence)).toEqual([8, 1])
  expect(result[3].events.map((entry) => entry.sequence)).toEqual([6])
})

test('isolates searches that overlap indexing, eviction and a later read of the same thread', async () => {
  const filler = 'unrelated '.repeat(6600)

  const events = (name: string) =>
    sequenced([queued('a', filler), accept('a'), queued('b', name), accept('b')])

  const queries = Array.from({ length: 66 }, (_, i) => ThreadId.make(String(i)))

  const results = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* makeThreadLog

        const pages = yield* Effect.all(
          [
            read(primary, events('Café A'), search),
            read(other, events('Café B'), search),
            ...queries.map((thread) => read(thread, sequenced(initial), search)),
          ],
          { concurrency: 'unbounded' },
        )

        const updated = yield* read(primary, events('Café C'), search)

        return [...pages.slice(0, 2), updated].map((page) =>
          page.events.map((record) => record.text),
        )
      }),
    ),
  )

  expect(results).toEqual([['Café A'], ['Café B'], ['Café C']])
})

test('lists another thread while a ranked search yields between batches', async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* makeThreadLog
        const finished = yield* Deferred.make<void>()
        const first = 'Café ' + 'beans '.repeat(12_000)

        const entries = sequenced([
          queued('a', first),
          accept('a'),
          queued('b', 'Café B'),
          accept('b'),
        ])

        const build = yield* read(primary, entries, search).pipe(
          Effect.tap(() => Deferred.succeed(finished, undefined)),
          Effect.forkChild({ startImmediately: true }),
        )

        const listing = yield* read(other, sequenced(initial), {})
        const completed = yield* Deferred.isDone(finished)
        const ranked = yield* Fiber.join(build)

        return { listing: listing.events[0]?.text, completed, top: ranked.events[0]?.text }
      }),
    ),
  )

  expect(result).toEqual({ listing: 'Café central', completed: false, top: 'Café B' })
})

test('reclaims older indexes when multibyte text fills the shared page budget', async () => {
  const data = '界'.repeat(2000)

  const history = (label: string) =>
    sequenced(
      Array.from({ length: 1500 }, (_, index) => ({
        _tag: 'ItemCompleted' as const,
        runId,
        responseId: ResponseId.make(String(index)),
        item: { _tag: 'AssistantText' as const, text: label + ' ' + data },
      })),
    )

  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const read = yield* makeThreadLog

        yield* read(primary, history('Café A'), search)

        return yield* read(other, history('Café B'), { ...search, limit: 1 })
      }),
    ),
  )

  expect(result.events[0]?.text).toStartWith('Café B')
  expect(result.more).toBe(true)
})
