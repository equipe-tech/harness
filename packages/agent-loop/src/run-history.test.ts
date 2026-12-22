import { expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Fiber, Result } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { estimateContext } from './history-compaction.ts'
import { installHistoryRevisions } from './history-revisions.ts'
import { makeThreadHistoryCache } from './thread-history-cache.ts'
import {
  contextMessages,
  modelContext,
  pendingInput,
  recoveryEvents,
  submittedInput,
} from './thread-projections.ts'
import { recallEvents } from './thread-recall.ts'
import { projectThreadRun } from './thread-status.ts'

const thread = ThreadId.make('large')
const other = ThreadId.make('other')
const previous = RunId.make('previous')
const current = RunId.make('current')
const inputId = InputId.make('first')
const queued = InputId.make('queued')
const toolCallId = ToolCallId.make('read')
const responseId = ResponseId.make('response')
const cellId = CellId.make('running')

const output = 'archived ' + 'x'.repeat(5000)

const cut = (firstKept: number): ThreadEventData => ({
  _tag: 'HistoryCompacted',
  runId: current,
  firstKept,
  reason: 'Trigger',
  summary: 'Use the indexed result.',
  dropped: 0,
  excerpts: [],
})

const completed: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    inputId,
    text: 'Inspect',
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', inputId, runId: previous },
  {
    _tag: 'ItemCompleted',
    runId: previous,
    responseId,
    item: { _tag: 'ToolCall', toolCallId, name: 'read', arguments: 'notes' },
  },
  { _tag: 'ToolCallStarted', runId: previous, toolCallId },
  {
    _tag: 'ToolCallFinished',
    runId: previous,
    toolCallId,
    outcome: { _tag: 'Completed', content: output },
  },
  { _tag: 'RunEnded', runId: previous },
]

const history: ReadonlyArray<ThreadEventData> = [
  ...completed,
  {
    _tag: 'InputQueued',
    inputId: queued,
    text: 'Later',
    delivery: 'FollowUp',
    attachments: [],
    mentions: [],
  },
  {
    _tag: 'ItemCompleted',
    runId: current,
    responseId: ResponseId.make('active'),
    item: { _tag: 'ToolCall', toolCallId, name: 'exec', arguments: 'work()' },
  },
  { _tag: 'ToolCallStarted', runId: current, toolCallId },
  { _tag: 'CellStarted', runId: current, cellId, toolCallId },
  {
    _tag: 'ToolCallStarted',
    runId: current,
    toolCallId: ToolCallId.make('nested'),
    nested: { cellId, line: 5, name: 'read', arguments: 'next' },
  },
]

const memory = SqliteClient.layer({ filename: ':memory:' })

const scenario = (budget: number, firstKept = 12) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient

    yield* sql`CREATE TABLE thread_events (
    thread_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL,
    recorded_at INTEGER, output_zstd BLOB, PRIMARY KEY (thread_id, sequence)
  ) WITHOUT ROWID`

    yield* installHistoryRevisions(sql)

    const insert = (id: ThreadId, sequence: number, event: ThreadEventData) =>
      sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (${id}, ${sequence}, ${JSON.stringify(event)}, 1)`

    yield* Effect.forEach([...history, cut(firstKept)], (event, index) =>
      insert(thread, index + 1, event),
    )

    const cache = yield* makeThreadHistoryCache(sql, budget)
    const read = () => cache.readForRun(thread)

    return { cache, read, insert, sql }
  })

test('a follower crossing a compaction receives the missing events without displacing the active exchange', () =>
  Effect.gen(function* () {
    const { cache, read, insert } = yield* scenario(2500, 7)
    const active = yield* read()

    expect(yield* cache.readForFollow(thread, 6)).toBe(active)

    expect((yield* cache.readForFollow(thread, 4)).map(({ sequence }) => sequence)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ])

    yield* insert(thread, 13, { _tag: 'InputAccepted', inputId: queued, runId: current })

    const recent = yield* cache.readForFollow(thread, 12)

    expect(recent.map(({ sequence }) => sequence)).toEqual([6, 7, 8, 9, 10, 11, 12, 13])
    expect(projectThreadRun(recent).runId).toBe(current)
    expect(yield* read()).toBe(recent)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('an oversized history keeps the active exchange hot and retrieves archived input on retry', () =>
  Effect.gen(function* () {
    const { cache, read, insert, sql } = yield* scenario(2500)

    const active = yield* read()

    expect(yield* read()).toBe(active)
    expect(active.map(({ sequence }) => sequence)).toEqual([6, 7, 8, 9, 10, 11, 12])
    expect(yield* cache.peek(thread)).toBeUndefined()

    const retry = yield* cache.readForRun(thread, inputId)

    expect(submittedInput(retry, inputId)?.text).toBe('Inspect')
    expect(yield* cache.readForRun(thread, InputId.make('fresh'))).toBe(active)
    expect(pendingInput(active).map(({ text }) => text)).toEqual(['Later'])

    expect(contextMessages(modelContext(active))).toEqual([
      { _tag: 'RunNote', text: 'Use the indexed result.' },
      {
        _tag: 'ModelResponse',
        responseId: ResponseId.make('active'),
        items: [{ _tag: 'ToolCall', toolCallId, name: 'exec', arguments: 'work()' }],
      },
    ])

    expect(recoveryEvents(active).map(({ toolCallId }) => String(toolCallId))).toEqual([
      'read',
      'nested',
    ])

    const complete = yield* cache.read(thread)

    expect(recallEvents(complete, { sequence: 5, limit: 46 })).toEqual(
      Result.succeed(
        '[5] tool result of read\nCharacters 0-46 of 5047. Continue with offset 46.\n\nArguments:\nnotes\n\nOutcome: completed\n\narchived',
      ),
    )

    expect(yield* read()).toBe(active)

    yield* insert(thread, 13, { _tag: 'InputAccepted', inputId: queued, runId: current })

    const extended = yield* read()

    expect(pendingInput(extended)).toEqual([])
    expect(extended.at(-1)?.sequence).toBe(13)
    expect(extended[0]).toBe(active[0])

    yield* sql`UPDATE thread_events SET payload = json_set(payload, '$.text', 'Revised')
      WHERE thread_id = ${thread} AND sequence = 1`

    const cold = yield* makeThreadHistoryCache(sql, 2500)

    expect(submittedInput(yield* cold.readForRun(thread, inputId), inputId)?.text).toBe('Revised')
    expect(submittedInput(yield* cache.readForRun(thread, inputId), inputId)?.text).toBe('Revised')
    expect(submittedInput(yield* read(), inputId)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('an old run can leave the active view and still recover its exchange on a late reference', () =>
  Effect.gen(function* () {
    const { read, insert, sql } = yield* scenario(2500)
    const retired = RunId.make('retired' + 'x'.repeat(3000))

    yield* sql`UPDATE thread_events SET payload = json_set(payload, '$.runId', ${retired})
      WHERE thread_id = ${thread} AND sequence BETWEEN 2 AND 6`

    yield* insert(thread, 13, { _tag: 'InputAccepted', inputId: queued, runId: current })

    yield* read()

    const active = yield* read()

    expect(active[0]).toMatchObject({ _tag: 'InputQueued', sequence: 7 })
    expect(projectThreadRun(active)).toEqual({ runId: current, lastRunId: current })

    yield* insert(thread, 14, {
      _tag: 'ItemCompleted',
      runId: retired,
      responseId: ResponseId.make('late'),
      item: { _tag: 'AssistantText', text: 'late reply' },
    })

    const restored = yield* read()

    expect(restored.find(({ sequence }) => sequence === 5)).toMatchObject({
      outcome: { _tag: 'Completed', content: output },
    })

    expect(submittedInput(restored, inputId)?.text).toBe('Inspect')
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a revision of an archived exchange forces the next run to recover the unfinished call', () =>
  Effect.gen(function* () {
    const { read, sql } = yield* scenario(2500)

    yield* read()

    yield* sql`DELETE FROM thread_events WHERE thread_id = ${thread} AND sequence = 5`

    const active = yield* read()

    expect(
      recoveryEvents(active).map(({ runId, toolCallId }) => [String(runId), String(toolCallId)]),
    ).toEqual([
      ['previous', 'read'],
      ['current', 'read'],
      ['current', 'nested'],
    ])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

const underPressure = Effect.gen(function* () {
  const store = yield* scenario(7500)
  const { cache, read, insert } = store

  yield* insert(thread, 13, {
    _tag: 'CommandSessionClosed',
    runId: previous,
    sessionId: 7,
    reason: 'Lost',
  })

  const full = yield* cache.read(thread)
  const initial = yield* read()
  const original = yield* cache.peek(thread)

  yield* insert(other, 1, {
    _tag: 'ItemCompleted',
    runId: previous,
    responseId,
    item: { _tag: 'AssistantText', text: 'y'.repeat(2500) },
  })

  const small = yield* cache.readForRun(other)

  yield* TestClock.adjust('1 minute')

  const active = yield* read()

  return { ...store, initial, original, full, active, small }
})

test('makes space for another thread without evicting the first run or hiding late command closures', () =>
  Effect.gen(function* () {
    const { cache, read, initial, original, full, active, small } = yield* underPressure

    expect(initial[0]).toBe(full[5])
    expect(original).toBe(full)
    expect(active[0]).toBe(full[5])
    expect(active.at(-1)).toMatchObject({ _tag: 'CommandSessionClosed', sessionId: 7 })
    expect(active.some(({ sequence }) => sequence === 5)).toBe(false)
    expect(yield* cache.peek(thread)).toBeUndefined()
    expect(yield* cache.peek(other)).toBe(small)
    expect((yield* cache.read(thread)).length).toBe(13)
    expect(yield* cache.peek(thread)).toBeUndefined()
    expect(yield* cache.peek(other)).toBe(small)

    yield* TestClock.adjust('4 minutes')

    const restored = yield* cache.read(thread)

    expect(yield* cache.peek(thread)).toBe(restored)
    expect(yield* cache.read(thread)).toBe(restored)
    expect(yield* read()).toBe(active)
    expect(restored[5]).toBe(active[0])
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('a complete read after pressure uses the revised payload even when the last sequence matches', () =>
  Effect.gen(function* () {
    const { cache, sql } = yield* underPressure

    yield* TestClock.adjust('4 minutes')

    yield* sql`UPDATE thread_events SET payload = json_set(payload, '$.text', 'Revised')
      WHERE thread_id = ${thread} AND sequence = 7`

    const restored = yield* cache.read(thread)

    expect(pendingInput(restored).map(({ text }) => text)).toEqual(['Revised'])
    expect(yield* cache.peek(thread)).toBe(restored)
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('a complete read after pressure includes an appended event exactly once', () =>
  Effect.gen(function* () {
    const { cache, insert } = yield* underPressure

    yield* TestClock.adjust('4 minutes')

    yield* insert(thread, 14, { _tag: 'InputAccepted', inputId: queued, runId: current })

    const restored = yield* cache.read(thread)

    expect(restored.at(-1)?.sequence).toBe(14)
    expect((yield* cache.peek(thread))?.length).toBe(14)
    expect(yield* cache.read(thread)).toBe(restored)
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('a full history can join its retained prefix across advancing cuts without gaps', () =>
  Effect.gen(function* () {
    const { cache, read, insert } = yield* scenario(24_000)

    yield* cache.watch(thread)

    const active = yield* read()
    const original = yield* cache.peek(thread)

    expect(active[0]?.sequence).toBe(6)
    expect(original?.length).toBe(12)

    yield* insert(thread, 13, { _tag: 'InputAccepted', inputId: queued, runId: current })

    yield* insert(thread, 14, cut(14))

    expect((yield* read())[0]?.sequence).toBe(7)

    yield* insert(thread, 15, {
      _tag: 'RunPaused',
      runId: current,
      reason: 'StreamFailed',
      message: 'Retry',
    })

    const latest = yield* read()

    expect(projectThreadRun(latest).failure?.message).toBe('Retry')

    for (const events of [
      yield* cache.peek(thread),
      yield* cache.read(thread),
      yield* cache.readForRun(thread, inputId),
    ]) {
      expect(events?.map((event) => event.sequence)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
      ])

      expect(events?.[4]).toBe(original?.[4])
    }

    const complete = yield* cache.read(thread)

    expect(yield* cache.peek(thread)).toBe(complete)
    expect(yield* read()).toBe(latest)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

const fullLoads = () => {
  const loads: Array<unknown> = []

  const observe = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const [query, params] = statement.compile()

        if (query.includes('CASE WHEN sequence >') && params[0] === 0) {
          loads.push(query)
        }

        return Effect.succeed(statement)
      }),
    )

  return { loads, observe }
}

const complete = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]

const sequencesOf = (events: ReadonlyArray<{ readonly sequence: number }> | undefined) =>
  events?.map(({ sequence }) => sequence)

test('a run releases settled events that nobody reads and one detail read restores them', () =>
  Effect.gen(function* () {
    const { cache, read } = yield* scenario(24_000)
    const { loads, observe } = fullLoads()
    const active = yield* read()

    expect(sequencesOf(active)).toEqual([6, 7, 8, 9, 10, 11, 12])
    expect(yield* cache.peek(thread)).toBeUndefined()

    const detail = yield* observe(cache.detail(thread))

    expect(sequencesOf(detail)).toEqual(complete)
    expect(detail?.[5]).toBe(active[0])
    expect(yield* observe(cache.detail(thread))).toBe(detail)
    expect(yield* read()).toBe(active)
    expect(loads).toHaveLength(1)

    yield* TestClock.adjust('4 minutes')

    yield* read()

    expect(yield* cache.peek(thread)).toBe(detail)

    yield* TestClock.adjust('1 minute')

    expect(yield* read()).toBe(active)
    expect(yield* cache.peek(thread)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('a watched thread keeps its event objects across cuts and long pauses', () =>
  Effect.gen(function* () {
    const { cache, read, insert } = yield* scenario(24_000)
    const { loads, observe } = fullLoads()

    yield* read()

    yield* insert(thread, 13, { _tag: 'InputAccepted', inputId: queued, runId: current })

    yield* Effect.gen(function* () {
      yield* cache.watch(thread)

      const opened = yield* observe(cache.detail(thread))

      expect(sequencesOf(opened)).toEqual([...complete, 13])

      yield* insert(thread, 14, cut(14))

      yield* observe(read())

      yield* TestClock.adjust('4 minutes')

      yield* observe(read())

      yield* TestClock.adjust('4 minutes')

      yield* observe(read())

      const later = yield* observe(cache.detail(thread))

      expect(sequencesOf(later)).toEqual([...complete, 13, 14])
      expect(later?.slice(0, 13).every((event, index) => event === opened?.[index])).toBe(true)
      expect(loads).toHaveLength(1)
    }).pipe(Effect.scoped)

    yield* TestClock.adjust('4 minutes')

    yield* read()

    expect(sequencesOf(yield* cache.peek(thread))).toEqual([...complete, 13, 14])

    yield* TestClock.adjust('1 minute')

    yield* read()

    expect(yield* cache.peek(thread)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('a detail that finishes after a run read uses the event objects of the run', () =>
  Effect.gen(function* () {
    const { cache, read, insert } = yield* scenario(24_000)
    const selected = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    yield* cache.watch(thread)

    yield* cache.detail(thread)

    yield* insert(thread, 13, { _tag: 'InputAccepted', inputId: queued, runId: current })

    const pending = yield* cache.detail(thread).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Deferred.succeed(selected, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(statement),
        ),
      ),
      Effect.forkChild({ startImmediately: true }),
    )

    yield* Deferred.await(selected)

    const active = yield* read()

    yield* Deferred.succeed(release, undefined)

    const detail = yield* Fiber.join(pending)

    expect(sequencesOf(detail)).toEqual([...complete, 13])
    expect(detail?.at(-1)).toBe(active.at(-1))
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a run that started before a detail keeps the complete history the detail attached', () =>
  Effect.gen(function* () {
    const { cache, read } = yield* scenario(24_000)
    const { loads, observe } = fullLoads()
    const selected = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const active = yield* read()

    yield* cache.watch(thread)

    const pending = yield* read().pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Deferred.succeed(selected, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(statement),
        ),
      ),
      Effect.forkChild({ startImmediately: true }),
    )

    yield* Deferred.await(selected)

    const detail = yield* observe(cache.detail(thread))

    yield* Deferred.succeed(release, undefined)

    expect(yield* Fiber.join(pending)).toBe(active)
    expect(sequencesOf(detail)).toEqual(complete)
    expect(yield* cache.peek(thread)).toBe(detail)
    expect(yield* observe(cache.detail(thread))).toBe(detail)
    expect(loads).toHaveLength(1)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a watched thread keeps its complete history when the run view expires', () =>
  Effect.gen(function* () {
    const { cache, read } = yield* scenario(24_000)
    const { loads, observe } = fullLoads()

    yield* read()

    yield* TestClock.adjust('4 minutes')

    yield* cache.watch(thread)

    const opened = yield* observe(cache.detail(thread))

    yield* TestClock.adjust('1 minute')

    expect(yield* observe(cache.detail(thread))).toBe(opened)

    yield* TestClock.adjust('4 minutes')

    expect(yield* observe(cache.detail(thread))).toBe(opened)
    expect(loads).toHaveLength(1)

    yield* TestClock.adjust('5 minutes')

    expect(sequencesOf(yield* observe(cache.detail(thread)))).toEqual(complete)
    expect(loads).toHaveLength(2)
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('a detail ahead of the run shares the budget with the run view', () =>
  Effect.gen(function* () {
    const { cache, read, insert } = yield* scenario(9250)

    yield* read()

    yield* insert(thread, 13, {
      _tag: 'ItemCompleted',
      runId: current,
      responseId: ResponseId.make('recent'),
      item: { _tag: 'AssistantText', text: 'z'.repeat(2000) },
    })

    yield* cache.watch(thread)

    const detail = yield* cache.detail(thread)

    expect(sequencesOf(detail)).toEqual([...complete, 13])
    expect(yield* cache.detail(thread)).toBe(detail)

    const active = yield* read()

    expect(active.at(-1)).toBe(detail?.at(-1))
    expect(yield* cache.detail(thread)).toBe(detail)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a run reuses the events that a detail read after its complete history', () =>
  Effect.gen(function* () {
    const { cache, read, insert } = yield* scenario(24_000)

    yield* read()

    yield* cache.watch(thread)

    yield* cache.detail(thread)

    yield* insert(thread, 13, { _tag: 'InputAccepted', inputId: queued, runId: current })

    const detail = yield* cache.detail(thread)
    const active = yield* read()

    expect(sequencesOf(detail)).toEqual([...complete, 13])
    expect(active.at(-1)).toBe(detail?.at(-1))
    expect((yield* cache.detail(thread))?.at(-1)).toBe(detail?.at(-1))
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a detail that cannot fit beside the run view is complete and leaves the run in place', () =>
  Effect.gen(function* () {
    const { cache, read } = yield* scenario(2500)
    const active = yield* read()

    yield* cache.watch(thread)

    const detail = yield* cache.detail(thread)

    expect(sequencesOf(detail)).toEqual(complete)
    expect(detail?.[4]).toMatchObject({ outcome: { _tag: 'Completed', content: output } })
    expect(yield* cache.peek(thread)).toBeUndefined()
    expect(yield* read()).toBe(active)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a retry of an archived input holds the complete history for five minutes', () =>
  Effect.gen(function* () {
    const { cache, read } = yield* scenario(24_000)

    yield* read()

    const retry = yield* cache.readForRun(thread, inputId)

    expect(submittedInput(retry, inputId)?.text).toBe('Inspect')

    yield* TestClock.adjust('4 minutes')

    yield* read()

    expect(yield* cache.peek(thread)).toBe(retry)

    yield* TestClock.adjust('1 minute')

    yield* read()

    expect(yield* cache.peek(thread)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('a new cut that reaches back to an archived call restores the full exchange', () =>
  Effect.gen(function* () {
    const { read, insert } = yield* scenario(2500)

    yield* read()

    yield* insert(thread, 13, cut(3))

    const messages = contextMessages(modelContext(yield* read()))

    expect(messages[1]).toMatchObject({ _tag: 'ModelResponse', responseId })

    expect(messages[2]).toMatchObject({
      _tag: 'ToolResult',
      toolCallId,
      outcome: { _tag: 'Completed', content: output },
    })
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a response that continues across the cut stays attached to its original draft', () =>
  Effect.gen(function* () {
    const { read, insert } = yield* scenario(2500)

    yield* read()

    yield* insert(thread, 13, {
      _tag: 'ItemCompleted',
      runId: current,
      responseId,
      item: { _tag: 'AssistantText', text: 'continuation' },
    })

    const messages = contextMessages(modelContext(yield* read()))

    expect(messages.map((message) => message._tag)).toEqual(['RunNote', 'ModelResponse'])
    expect(messages[1]).toMatchObject({ responseId: 'active' })
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a late usage measurement uses the prompt from before compaction', () =>
  Effect.gen(function* () {
    const { read, insert } = yield* scenario(2500, 8)

    yield* read()

    yield* insert(thread, 13, {
      _tag: 'ResponseEnded',
      runId: current,
      responseId: ResponseId.make('active'),
      model: 'stub',
      usage: { input: 1400, output: 15, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 8,
    })

    for (const events of [yield* read(), yield* read()]) {
      const estimate = estimateContext({
        events,
        model: { id: 'stub', imageInput: false, contextWindow: 1000 },
        systemPrompt: 'prompt',
        tools: [],
      })

      expect(estimate.tokens).toBe(53)
    }
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

const collectedCell = (content: string): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'ToolCallFinished',
    runId: current,
    toolCallId: ToolCallId.make('nested'),
    nested: { cellId, line: 5 },
    outcome: { _tag: 'Completed', content: output },
  },
  { _tag: 'CellEnded', runId: current, cellId, status: 'Completed' },
  {
    _tag: 'ToolCallFinished',
    runId: current,
    toolCallId,
    cellDelivery: { cellId, status: 'Collected' },
    outcome: { _tag: 'Completed', content },
  },
]

test.each([
  [10_000, true, 15],
  [7600, true, undefined],
  [5000, false, undefined],
] as const)(
  'a cut charges the first surviving shared reply in full at a budget of %i',
  (budget, retained, completeLength) =>
    Effect.gen(function* () {
      const { cache, read, insert } = yield* scenario(budget, 7)

      yield* cache.watch(thread)

      yield* Effect.forEach(collectedCell(output), (event, index) =>
        insert(thread, 13 + index, event),
      )

      const active = yield* read()

      expect(
        active.filter((event) => event._tag === 'ToolCallFinished').map((event) => event.sequence),
      ).toEqual([13, 15])

      expect((yield* read()) === active).toBe(retained)
      expect((yield* cache.peek(thread))?.length).toBe(completeLength)
    }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise),
)

test('releases a collected cell journal only after the next cut and keeps the result available for recall', () =>
  Effect.gen(function* () {
    const { read, insert, cache } = yield* scenario(2500)

    yield* read()

    yield* Effect.forEach(collectedCell('Read the file.'), (event, index) =>
      insert(thread, 13 + index, event),
    )

    expect((yield* read()).some(({ sequence }) => sequence === 13)).toBe(true)

    yield* insert(thread, 16, cut(16))

    yield* read()

    const active = yield* read()

    expect(active.map(({ sequence }) => sequence)).toEqual([6, 7, 8, 9, 10, 12, 14, 15, 16])
    expect(recoveryEvents(active)).toEqual([])

    const sources = yield* cache.readForSequence(thread, 13)

    if (!sources) {
      return yield* Effect.die('Expected indexed sources for the collected call')
    }

    const result = yield* Effect.fromResult(recallEvents(sources, { sequence: 13, limit: 8000 }))

    expect(result).toContain(`Arguments:\nnext\n\nOutcome: completed\n\n${output}`)

    expect(contextMessages(modelContext(active))).toEqual([
      { _tag: 'RunNote', text: 'Use the indexed result.' },
    ])

    const saved = yield* cache.read(thread)

    expect(saved.find(({ sequence }) => sequence === 13)).toMatchObject({
      outcome: { _tag: 'Completed', content: output },
    })

    yield* insert(thread, 17, {
      _tag: 'CellOutputLost',
      runId: current,
      cellId,
      status: 'Completed',
    })

    const restored = yield* read()

    expect(restored.find(({ sequence }) => sequence === 13)).toMatchObject({
      outcome: { _tag: 'Completed', content: output },
    })

    yield* insert(thread, 18, cut(18))

    yield* read()

    expect((yield* read()).some(({ sequence }) => sequence === 13)).toBe(true)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a reused input ID cannot cause a new queue entry to disappear', () =>
  Effect.gen(function* () {
    const { read, insert } = yield* scenario(2500)

    yield* read()

    yield* insert(thread, 13, {
      _tag: 'InputQueued',
      inputId,
      delivery: 'Interrupt',
      text: 'Amend',
      attachments: [],
      mentions: [],
    })

    yield* read()

    const active = yield* read()

    expect(submittedInput(active, inputId)?.text).toBe('Inspect')
    expect(pendingInput(active).map(({ text }) => text)).toEqual(['Later', 'Amend'])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))
