import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { QuotaLedger, readQuota } from './quota-ledger.ts'

const first = { provider: 'fixture', account: 'first' }
const second = { provider: 'fixture', account: 'second' }
const anonymous = { provider: 'fixture' }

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
