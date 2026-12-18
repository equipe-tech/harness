import { expect, test } from 'bun:test'

import { SqliteClient } from '@effect/sql-sqlite-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient, Statement } from 'effect/sql'
import { LockTimeoutError, SqlError } from 'effect/sql/SqlError'
import { TestClock } from 'effect/testing'

import { installHistoryRevisions } from './history-revisions.ts'
import { makeThreadHistoryCache } from './thread-history-cache.ts'

const thread = ThreadId.make('held')

const seeded = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient

  yield* sql`CREATE TABLE thread_events (
    thread_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload TEXT NOT NULL,
    recorded_at INTEGER, PRIMARY KEY (thread_id, sequence)
  ) WITHOUT ROWID`

  yield* installHistoryRevisions(sql)

  yield* sql`INSERT INTO thread_events VALUES ('held', 1, '{"_tag":"RunEnded","runId":"run"}', 1)`

  return sql
})

const memory = SqliteClient.layer({ filename: ':memory:' })

test('returns decoded events uncached when only the coverage read loses admission', () =>
  Effect.gen(function* () {
    const database = yield* seeded
    let leases = 0

    const sql = yield* SqlClient.make({
      driver: database.driver,
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
      acquirer: Effect.suspend(() => {
        leases += 1

        return leases === 2 || leases === 3
          ? Effect.fail(
              new SqlError({
                reason: new LockTimeoutError({
                  cause: 'Database reader queue full',
                  operation: 'acquire',
                }),
              }),
            )
          : database.reserve
      }),
    })

    const cache = makeThreadHistoryCache(sql)

    expect((yield* cache.read(thread)).map(({ _tag }) => _tag)).toEqual(['RunEnded'])
    expect(yield* cache.peek(thread)).toBeUndefined()

    const denied = yield* Effect.flip(cache.read(thread))

    expect(denied._tag).toBe('SqlError')
    expect((yield* cache.read(thread)).length).toBe(1)
    expect((yield* cache.peek(thread))?.length).toBe(1)
  }).pipe(Effect.provide([memory, Reactivity.layer]), Effect.runPromise))

test('workspace peeks do not renew the five-minute deadline of a held history', () =>
  Effect.gen(function* () {
    const cache = makeThreadHistoryCache(yield* seeded)

    yield* cache.read(thread)

    yield* TestClock.adjust('4 minutes')

    expect((yield* cache.peek(thread))?.length).toBe(1)

    yield* TestClock.adjust('1 minute')

    expect(yield* cache.peek(thread)).toBeUndefined()
  }).pipe(Effect.provide([memory, TestClock.layer()]), Effect.runPromise))

test('an empty read evicts idle histories even if the clock later moves back', () =>
  Effect.gen(function* () {
    const cache = makeThreadHistoryCache(yield* seeded)

    yield* cache.read(thread)

    yield* TestClock.adjust('5 minutes')

    yield* cache.read(ThreadId.make('empty'))

    yield* TestClock.setTime(0)

    expect(yield* cache.peek(thread)).toBeUndefined()
  }).pipe(Effect.provide([memory, TestClock.layer()]), Effect.runPromise))
