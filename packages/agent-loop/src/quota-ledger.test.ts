import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { QuotaLedger, readQuota, readQuotaWindows } from './quota-ledger.ts'
import { residentDatabaseWorkers, serverDatabase } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { withCatalog } from './workspace-change-journal.fixture.ts'

const first = { provider: 'fixture', account: 'first' }
const second = { provider: 'fixture', account: 'second' }
const anonymous = { provider: 'fixture' }

test('a quota lookup preserves warm runs and an observation revalidates both before reuse', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const store = yield* ThreadStore
      const ledger = yield* QuotaLedger
      const left = ThreadId.make('left')
      const right = ThreadId.make('right')

      const warm = Effect.fnUntraced(function* (id: ThreadId) {
        yield* store.append(id, { _tag: 'RunEnded', runId: RunId.make('before') })

        return yield* store.readForRun(id)
      })

      yield* database.writer.sql`
        CREATE TRIGGER amend_history AFTER INSERT ON provider_quota BEGIN
          UPDATE thread_events SET payload = json_set(payload, '$.runId', 'after')
          WHERE thread_id = 'right';
        END
      `

      const initial = yield* warm(left)
      const peer = yield* warm(right)

      expect(yield* ledger.limited('fixture', 'test')).toEqual(new Set())
      expect(yield* store.readForRun(left)).toBe(initial)
      expect(yield* store.readForRun(right)).toBe(peer)

      yield* ledger.observe({
        ...first,
        window: 300,
        usedPercent: 80,
        resetsAt: 1000,
        observedAt: 1,
      })

      yield* store.append(right, { _tag: 'RunEnded', runId: RunId.make('last') })

      expect(yield* store.readForRun(right)).toMatchObject([{ runId: 'after' }, { runId: 'last' }])
      expect((yield* store.readForRun(left))[0]).toBe(initial[0])
    }).pipe(
      Effect.provide(Layer.merge(QuotaLedger.sqlite(filename), ThreadStore.sqlite(filename))),
      Effect.provide(residentDatabaseWorkers(filename)),
    ),
  ))

const compareWindows = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const filename = join(directory, 'threads.sqlite')
  const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
  const { observe } = yield* Effect.provide(QuotaLedger, ledger)

  yield* observe({ ...first, window: 300, usedPercent: 25, resetsAt: 300_000, observedAt: 10 })

  yield* observe({ ...first, window: 300, usedPercent: 60, resetsAt: 300_000, observedAt: 20 })

  yield* observe({ ...first, window: 300, usedPercent: 99, resetsAt: 300_000, observedAt: 15 })

  yield* observe({ ...first, window: 10_080, usedPercent: 40, resetsAt: 7_000_000, observedAt: 20 })

  yield* observe({ ...second, window: 300, usedPercent: 99, resetsAt: 300_000, observedAt: 20 })

  yield* observe({
    ...anonymous,
    window: 'daily',
    usedPercent: 85,
    resetsAt: 300_000,
    observedAt: 21,
  })

  const results = yield* Effect.gen(function* () {
    const find = readQuota(yield* SqlClient.SqlClient)

    yield* TestClock.setTime(20)

    const fresh = yield* find(first)
    const separate = yield* find(second)
    const unnamed = yield* find(anonymous)

    yield* TestClock.setTime(300_000)

    const afterReset = yield* find(first)

    yield* TestClock.setTime(900_020)

    const afterFifteenMinutes = yield* find(first)

    yield* TestClock.setTime(7_000_000)

    const afterExpiry = yield* find(first)

    return { fresh, separate, unnamed, afterReset, afterFifteenMinutes, afterExpiry }
  }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))

  return results
})

test('selects the highest unexpired window for one account and keeps its observation time', async () => {
  const results = await compareWindows.pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  )

  expect(results).toEqual({
    fresh: { window: 300, usedPercent: 60, resetsAt: 300_000, observedAt: 20 },
    separate: { window: 300, usedPercent: 99, resetsAt: 300_000, observedAt: 20 },
    unnamed: { window: 'daily', usedPercent: 85, resetsAt: 300_000, observedAt: 21 },
    afterReset: { window: 10_080, usedPercent: 40, resetsAt: 7_000_000, observedAt: 20 },
    afterFifteenMinutes: { window: 10_080, usedPercent: 40, resetsAt: 7_000_000, observedAt: 20 },
    afterExpiry: undefined,
  })
})

test('concurrent quota openers converge and a current schema opens under a write lock', async () => {
  await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const filename = join(directory, 'threads.sqlite')

    yield* Effect.all(
      [Layer.build(QuotaLedger.sqlite(filename)), Layer.build(QuotaLedger.sqlite(filename))],
      { concurrency: 'unbounded' },
    )

    using writer = new Database(filename)

    writer.run('BEGIN IMMEDIATE')

    yield* Layer.build(QuotaLedger.sqlite(filename))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise)
})

test('reports an account at its limit for one provider only until that window resets', async () => {
  const observed = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const ledger = yield* Layer.build(QuotaLedger.sqlite(join(directory, 'threads.sqlite')))
    const { observe, limited } = yield* Effect.provide(QuotaLedger, ledger)
    const shared = { account: 'shared', window: 300, usedPercent: 100, observedAt: 10 }

    yield* observe({ ...shared, provider: 'Codex', resetsAt: 1000 })

    yield* observe({ ...shared, provider: 'Claude', resetsAt: 2000 })

    yield* observe({
      ...shared,
      provider: 'Codex',
      account: 'spare',
      usedPercent: 99,
      resetsAt: 9000,
    })

    const at = (time: number) =>
      TestClock.setTime(time).pipe(
        Effect.andThen(Effect.all([limited('Codex', 'gpt-6-luna'), limited('Claude', 'opus')])),
        Effect.map(([codex, claude]) => ({ codex: [...codex], claude: [...claude] })),
      )

    return [yield* at(999), yield* at(1000), yield* at(2000)]
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  )

  expect(observed).toEqual([
    { codex: ['shared'], claude: ['shared'] },
    { codex: [], claude: ['shared'] },
    { codex: [], claude: [] },
  ])
})

test('meters the highest applicable window without hiding other families from usage', async () => {
  const reads = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const { observe } = yield* Effect.provide(QuotaLedger, ledger)
    const account = { provider: 'Claude', account: 'work' }
    const shared = { ...account, observedAt: 0, resetsAt: 1000 }

    yield* observe({ ...shared, window: 'seven_day_opus', usedPercent: 100 })

    yield* observe({ ...shared, window: 'seven_day_sonnet', usedPercent: 75 })

    yield* observe({ ...shared, window: 'five_hour', usedPercent: 40, resetsAt: 500 })

    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const read = readQuota(sql)
      const sonnet = yield* read({ ...account, model: 'claude-sonnet-5-5' })
      const fable = yield* read({ ...account, model: 'fable' })
      const overall = yield* read(account)
      const usage = yield* readQuotaWindows(sql)(account)

      yield* TestClock.setTime(500)

      const expired = yield* read({ ...account, model: 'fable' })

      return { sonnet, fable, overall, expired, usage: usage.map(({ window }) => window) }
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  )

  expect(reads).toEqual({
    sonnet: { window: 'seven_day_sonnet', usedPercent: 75, observedAt: 0, resetsAt: 1000 },
    fable: { window: 'five_hour', usedPercent: 40, observedAt: 0, resetsAt: 500 },
    overall: { window: 'seven_day_opus', usedPercent: 100, observedAt: 0, resetsAt: 1000 },
    expired: undefined,
    usage: ['five_hour', 'seven_day_opus', 'seven_day_sonnet'],
  })
})

test('lists an account quota window until its exact reset time', async () => {
  const reads = await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const { observe } = yield* Effect.provide(QuotaLedger, ledger)

    yield* observe({ ...first, window: 300, usedPercent: 100, resetsAt: 5000, observedAt: 10 })

    return yield* Effect.gen(function* () {
      const read = readQuotaWindows(yield* SqlClient.SqlClient)

      yield* TestClock.setTime(4999)

      const before = yield* read(first)

      yield* TestClock.setTime(5000)

      const atReset = yield* read(first)

      return { before, atReset }
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  )

  expect(reads).toEqual({
    before: [{ window: 300, usedPercent: 100, resetsAt: 5000, observedAt: 10 }],
    atReset: [],
  })
})
