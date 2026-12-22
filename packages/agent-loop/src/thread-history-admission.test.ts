import { expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient, Statement } from 'effect/sql'
import { LockTimeoutError, SqlError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import { hasCompressedReply } from './history-compression.ts'
import { installHistoryRevisions } from './history-revisions.ts'
import { ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'
import { makeThreadHistoryCache } from './thread-history-cache.ts'

const thread = ThreadId.make('held')

const seeded = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE thread_events (
    thread_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL,
    recorded_at INTEGER, output_zstd BLOB, PRIMARY KEY (thread_id, sequence)
  ) WITHOUT ROWID`

  yield* installHistoryRevisions(sql)

  yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 1, '{"_tag":"RunEnded","runId":"run"}', 1)`

  return sql
})

const memory = SqliteClient.layer({ filename: ':memory:' })

test('two cold watches leave capacity for cancellation on another thread', () =>
  Effect.gen(function* () {
    const cache = yield* makeThreadHistoryCache(yield* seeded)
    const start = Effect.forkChild({ startImmediately: true })
    const blocked = yield* Deferred.make<void>()
    const loading: Array<string> = []

    yield* cache.read(ThreadId.make('warmup'))

    const waiting = yield* Effect.forEach(['left', 'right'], (name) =>
      Effect.gen(function* () {
        const id = ThreadId.make(name)

        yield* cache.watch(id)

        return yield* cache.detail(id).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            loading.push(id)

            return Deferred.await(blocked).pipe(Effect.as(statement))
          }),
          start,
        )
      }),
    )

    expect(loading).toEqual(['left', 'right'])

    const cancelled = yield* cache.read(thread).pipe(
      Effect.provideService(ReaderPriority, 'Cancel'),
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        loading.push(thread)

        return Effect.succeed(statement)
      }),
      start,
    )

    expect(loading).toEqual(['left', 'right', 'held'])
    expect(yield* Fiber.join(cancelled)).toMatchObject([{ _tag: 'RunEnded', sequence: 1 }])

    yield* Deferred.succeed(blocked, undefined)

    yield* Fiber.joinAll(waiting)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a full detail queue gives the workspace a cache miss and leaves decode failures visible', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql)
    const started: Array<number> = []

    yield* cache.watch(thread)

    yield* cache.read(ThreadId.make('warmup'))

    const held = yield* Effect.forEach(Array.from({ length: 66 }), (_, index) =>
      Effect.gen(function* () {
        const id = ThreadId.make(`watch-${index}`)

        yield* cache.watch(id)

        return yield* cache.detail(id).pipe(
          Effect.provideService(Statement.CurrentTransformer, () => {
            started.push(index)

            return Effect.never
          }),
          Effect.forkChild({ startImmediately: true }),
        )
      }),
    )

    expect(started).toEqual([0, 1])
    expect(held.every((fiber) => fiber.pollUnsafe() === undefined)).toBe(true)
    expect(yield* cache.detail(thread)).toBeUndefined()

    yield* Fiber.interruptAll(held)

    yield* sql`UPDATE thread_events SET payload = 'null' WHERE sequence = 1`

    expect((yield* Effect.flip(cache.detail(thread)))._tag).toBe('SchemaError')
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test.each(['follower', 'subscriber'] as const)(
  'a %s waits for the same cold history and checks for commits after that snapshot',
  (kind) =>
    Effect.gen(function* () {
      const sql = yield* seeded
      const cache = yield* makeThreadHistoryCache(sql)
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const offsets: Array<unknown> = []

      if (kind === 'subscriber') {
        yield* cache.watch(thread)
      }

      const read = (owner: boolean) => {
        if (kind === 'subscriber') {
          return cache.detail(thread)
        }

        return owner ? cache.readForRun(thread) : cache.readForFollow(thread, 1)
      }

      const start = (owner: boolean) =>
        read(owner).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.gen(function* () {
              const [query, values] = statement.compile()

              if (query.includes('FROM thread_events')) {
                offsets.push(values[0])

                if (owner) {
                  yield* Deferred.succeed(reading, undefined)

                  yield* Deferred.await(release)
                } else {
                  yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 2,
                  '{"_tag":"RunCancelled","runId":"other"}', 2)`.pipe(Effect.orDie)
                }
              }

              return statement
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        )

      const owner = yield* start(true)

      yield* Deferred.await(reading)

      const follower = yield* start(false)

      yield* Deferred.succeed(release, undefined)

      expect((yield* Fiber.join(owner))?.map(({ sequence }) => sequence)).toEqual([1])
      expect((yield* Fiber.join(follower))?.map(({ sequence }) => sequence)).toEqual([1, 2])
      expect(offsets).toEqual([0, 1])
    }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise),
)

test('closing the last watch during a cold read releases its detail after the read finishes', () =>
  Effect.gen(function* () {
    const cache = yield* makeThreadHistoryCache(yield* seeded)
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const offsets: Array<unknown> = []

    const read = cache.detail(thread).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.gen(function* () {
          const [query, params] = statement.compile()

          if (query.includes('FROM thread_events')) {
            offsets.push(params[0])

            yield* Deferred.succeed(entered, undefined)

            yield* Deferred.await(release)
          }

          return statement
        }),
      ),
    )

    const pending = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* cache.watch(thread)

        const loading = yield* read.pipe(Effect.forkChild({ startImmediately: true }))

        yield* Deferred.await(entered)

        return loading
      }),
    )

    yield* Deferred.succeed(release, undefined)

    const first = yield* Fiber.join(pending)

    yield* cache.watch(thread)

    const next = yield* read

    expect(first).toMatchObject([{ _tag: 'RunEnded', sequence: 1 }])
    expect(next).toEqual(first)
    expect(next).not.toBe(first)
    expect(offsets).toEqual([0, 0])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a cold follower lets cancellation, submission and a transaction read the same thread', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const entered: Array<string> = []

    for (const kind of ['cancel', 'command', 'transaction']) {
      const cache = yield* makeThreadHistoryCache(sql)
      const reading = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const follower = yield* cache.readForFollow(thread, 0).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.gen(function* () {
            if (statement.compile()[0].includes('FROM thread_events')) {
              yield* Deferred.succeed(reading, undefined)

              yield* Deferred.await(release)
            }

            return statement
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      )

      yield* Deferred.await(reading)

      const read = cache.readForRun(thread).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          if (statement.compile()[0].includes('FROM thread_events')) {
            entered.push(kind)
          }

          return Effect.succeed(statement)
        }),
      )

      const urgent =
        kind === 'cancel'
          ? read.pipe(Effect.provideService(ReaderPriority, 'Cancel'))
          : kind === 'command'
            ? read.pipe(Effect.provideService(ThreadReadPolicy, () => 'Command'))
            : sql.withTransaction(read)

      const request = yield* urgent.pipe(Effect.forkChild({ startImmediately: true }))

      yield* Fiber.interrupt(request)

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.join(follower)
    }

    expect(entered).toEqual(['cancel', 'command', 'transaction'])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a cold load rejects corrupt rows after the first batch and migrates a saved question on retry', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql)

    yield* sql`WITH RECURSIVE positions(n) AS (
      SELECT 2 UNION ALL SELECT n + 1 FROM positions WHERE n < 1025
    ) INSERT INTO thread_events (thread_id, sequence, payload, recorded_at)
      SELECT 'held', n, '{"_tag":"RunEnded","runId":"run"}', n FROM positions`

    for (const payload of ['{', 'null', '{"_tag":"RunEnded"}']) {
      yield* sql`UPDATE thread_events SET payload = ${payload} WHERE sequence = 1025`

      expect((yield* Effect.flip(cache.readForRun(thread)))._tag).toBe('SchemaError')
      expect(yield* cache.peek(thread)).toBeUndefined()
    }

    yield* sql`UPDATE thread_events SET payload =
      '{"_tag":"QuestionAsked","runId":"run","toolCallId":"call","question":"Where?","options":["Here"]}'
      WHERE sequence = 1025`

    const events = yield* cache.readForRun(thread)

    expect(events).toHaveLength(1025)

    expect(events.at(-1)).toMatchObject({
      _tag: 'QuestionAsked',
      runId: 'run',
      toolCallId: 'call',
      questions: [{ question: 'Where?', field: 'SingleChoice', options: [{ label: 'Here' }] }],
      recordedAt: 1025,
      sequence: 1025,
    })
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('returns decoded events uncached when only the coverage read loses admission', () =>
  Effect.gen(function* () {
    const database = yield* seeded

    let deny = false

    const busy = new SqlError({
      reason: new LockTimeoutError({
        cause: 'Database reader queue full',
        operation: 'acquire',
      }),
    })

    const sql = yield* SqlClient.make({
      driver: database.driver,
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
      acquirer: Effect.suspend(() => (deny ? Effect.fail(busy) : database.reserve)),
    })

    const cache = yield* makeThreadHistoryCache(sql)

    const read = (reject?: string) =>
      cache.read(thread).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          deny = reject !== undefined && statement.compile()[0].includes(reject)

          return Effect.succeed(statement)
        }),
      )

    expect((yield* read('FROM sqlite_schema')).map(({ _tag }) => _tag)).toEqual(['RunEnded'])
    expect(yield* cache.peek(thread)).toBeUndefined()

    const denied = yield* Effect.flip(read('FROM thread_events'))

    expect(denied._tag).toBe('SqlError')

    yield* cache.watch(thread)

    expect(yield* Effect.flip(cache.detail(thread))).toMatchObject({
      _tag: 'SqlError',
      reason: { _tag: 'LockTimeoutError', operation: 'acquire' },
    })

    expect((yield* read()).length).toBe(1)
    expect((yield* cache.peek(thread))?.length).toBe(1)
  }).pipe(Effect.scoped, Effect.provide([memory, Reactivity.layer]), Effect.runPromise))

test('a workspace peek and a watched extension keep the original agent deadline', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql)

    yield* cache.read(thread)

    yield* TestClock.adjust('4 minutes')

    expect((yield* cache.peek(thread))?.length).toBe(1)

    yield* cache.watch(thread)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 2, '{"_tag":"RunEnded","runId":"other"}', 2)`

    const extended = yield* cache.detail(thread)

    expect(extended?.map(({ sequence }) => sequence)).toEqual([1, 2])

    yield* TestClock.adjust('1 minute')

    expect(yield* cache.peek(thread)).toBeUndefined()
    expect(yield* cache.detail(thread)).toBe(extended)
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

const savedReply = (content: string) =>
  JSON.stringify({
    _tag: 'ToolCallFinished',
    runId: 'run',
    toolCallId: 'read',
    nested: { cellId: 'cell', line: 1 },
    outcome: { _tag: 'Completed', content },
  })

test('detail lookups leave new replies uncompressed until a reader retains them', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql, 7000)
    const text = 'x'.repeat(32_768)

    yield* cache.readForRun(thread)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 2, ${savedReply(text)}, 2)`

    for (const events of [yield* cache.peek(thread), yield* cache.detail(thread)]) {
      expect(events?.at(-1)).toMatchObject({ sequence: 2, outcome: { content: text } })
      expect(events?.some(hasCompressedReply)).toBe(false)
    }

    yield* cache.watch(thread)

    const subscribed = yield* cache.detail(thread)

    expect(subscribed?.some(hasCompressedReply)).toBe(true)
    expect((yield* cache.detail(thread))?.at(-1)).toBe(subscribed?.at(-1))

    const retained = yield* cache.readForRun(thread)

    expect(retained.some(hasCompressedReply)).toBe(true)
    expect((yield* cache.peek(thread))?.at(-1)).toBe(retained.at(-1))
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a retained nested reply survives tail reads and a revision replaces its complete text', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql, 7000)

    const text = 'x'.repeat(32_768) + '\r\n\u0000📘\ud857'

    yield* sql`UPDATE thread_events SET payload = ${savedReply(text)} WHERE thread_id = 'held'`

    const [first] = yield* cache.readForRun(thread)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 2, '{"_tag":"RunEnded","runId":"run"}', 2)`

    const next = yield* cache.readForFollow(thread, 1)

    expect(next[0]).toBe(first)
    expect(next[1]).toMatchObject({ _tag: 'RunEnded', sequence: 2 })
    expect((yield* cache.peek(thread))?.[0]).toBe(first)

    if (first?._tag !== 'ToolCallFinished' || first.outcome._tag !== 'Completed') {
      throw new Error('Expected the saved reply.')
    }

    expect(first.outcome.content).toBe(text)
    expect(JSON.stringify(first.outcome)).toBe(JSON.stringify({ _tag: 'Completed', content: text }))

    yield* sql`UPDATE thread_events SET payload = ${savedReply('changed')} WHERE sequence = 1`

    expect(yield* cache.peek(thread)).toBeUndefined()
    expect((yield* cache.read(thread))[0]).toMatchObject({ outcome: { content: 'changed' } })
    expect(first.outcome.content).toBe(text)
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('a cold history can retain all large replies without giving the initial rows the whole budget', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const cache = yield* makeThreadHistoryCache(sql, 40_000)
    const reply = savedReply('value'.repeat(3200))

    yield* sql`
      INSERT INTO thread_events (thread_id, sequence, payload, recorded_at)
      SELECT 'held', value + 2, ${reply}, 2 FROM json_each('[0,1,2,3,4,5,6,7,8,9,10,11,12,13]')
    `

    const first = yield* cache.readForRun(thread)

    expect(first).toHaveLength(15)
    expect((yield* cache.peek(thread))?.at(-1)).toBe(first.at(-1))
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))

test('histories displaced by another run can resume from the tail until a revision or expiry', () =>
  Effect.gen(function* () {
    const sql = yield* seeded
    const other = ThreadId.make('other')
    const cache = yield* makeThreadHistoryCache(sql, 8000)
    const offsets: Array<unknown> = []

    const read = cache.readForRun(thread).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const [query, values] = statement.compile()

        if (query.includes('FROM thread_events')) {
          offsets.push(values[0])
        }

        return Effect.succeed(statement)
      }),
    )

    const item = JSON.stringify({
      _tag: 'ItemCompleted',
      runId: 'run',
      responseId: 'response',
      item: { _tag: 'AssistantText', text: 'accepted '.repeat(600) },
    })

    yield* sql`UPDATE thread_events SET payload = ${item} WHERE thread_id = 'held'`

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('other', 1, ${item}, 2)`

    const first = yield* read
    const active = yield* cache.readForRun(other)

    yield* sql`INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('held', 2, '{"_tag":"RunEnded","runId":"run"}', 3)`

    const refreshed = yield* read

    expect(refreshed.map(({ _tag }) => _tag)).toEqual(['ItemCompleted', 'RunEnded'])
    expect(refreshed[0]).toBe(first[0])
    expect(offsets).toEqual([0, 1])
    expect(yield* cache.peek(thread)).toBe(refreshed)
    expect(yield* cache.peek(other)).toBe(active)

    yield* cache.readForRun(other)

    yield* sql`UPDATE thread_events SET payload = '{"_tag":"RunCancelled","runId":"old"}'
      WHERE thread_id = 'held' AND sequence = 1`

    expect(yield* cache.peek(thread)).toBeUndefined()
    expect((yield* read).map(({ _tag }) => _tag)).toEqual(['RunCancelled', 'RunEnded'])
    expect(offsets).toEqual([0, 1, 2, 0])

    yield* sql`UPDATE thread_events SET payload = ${item} WHERE thread_id = 'held' AND sequence = 1`

    yield* read

    yield* cache.readForRun(other)

    yield* TestClock.adjust('5 minutes')

    yield* read

    expect(offsets).toEqual([0, 1, 2, 0, 2, 0, 0])
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('an empty read evicts idle histories even if the clock later moves back', () =>
  Effect.gen(function* () {
    const cache = yield* makeThreadHistoryCache(yield* seeded)

    yield* cache.read(thread)

    yield* TestClock.adjust('5 minutes')

    yield* cache.read(ThreadId.make('empty'))

    yield* TestClock.setTime(0)

    expect(yield* cache.peek(thread)).toBeUndefined()
  }).pipe(Effect.scoped, Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('cold histories leave room for a warm thread and admit cancellation ahead of new loads', () =>
  Effect.gen(function* () {
    const cache = yield* makeThreadHistoryCache(yield* seeded)
    const read = () => cache.readForRun(thread)
    const active = yield* read()
    const entered: Array<string> = []
    const first = yield* Deferred.make<void>()
    const second = yield* Deferred.make<void>()

    const start = (name: string, hold?: Deferred.Deferred<void>) =>
      cache.readForRun(ThreadId.make(name)).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.gen(function* () {
            entered.push(name)

            if (hold) {
              yield* Deferred.await(hold)
            }

            return statement
          }),
        ),
        Effect.provideService(ReaderPriority, name === 'cancel' ? 'Cancel' : 'Thread'),
        Effect.forkChild({ startImmediately: true }),
      )

    const a = yield* start('a', first)
    const b = yield* start('b', second)
    const obsolete = yield* start('obsolete')
    const waiting = yield* start('waiting')
    const cancel = yield* start('cancel')

    expect(entered).toEqual(['a', 'b'])

    yield* Fiber.interrupt(obsolete)

    expect(yield* read()).toBe(active)

    yield* Deferred.succeed(first, undefined)

    yield* Fiber.join(cancel)

    yield* Deferred.succeed(second, undefined)

    yield* Fiber.joinAll([a, b, waiting])

    expect(entered).toEqual(['a', 'b', 'cancel', 'waiting'])
  }).pipe(Effect.scoped, Effect.provide(memory), Effect.runPromise))
