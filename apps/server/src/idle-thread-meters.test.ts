import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { SqliteClient } from '@effect/sql-sqlite-bun'
import { QuotaLedger } from '@harness/agent-loop/quota-ledger'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { watchMeters } from './idle-thread-meters.ts'
import { makeQuotaReader, noMeterSources } from './workspace-meters.ts'

test('a quota that expired between monitor checks reappears when the clock moves back', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(ledger))

    yield* observe({
      provider: 'Claude',
      window: 'five_hour',
      usedPercent: 70,
      observedAt: 0,
      resetsAt: 100,
    })

    const meters = watchMeters(noMeterSources)
    const thread = ThreadId.make('thread')

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient

      yield* TestClock.setTime(90)

      yield* meters

      yield* TestClock.setTime(110)

      const read = yield* makeQuotaReader(sql, noMeterSources, [thread])

      const expired = yield* read('Claude')

      expect(expired.quota).toBeUndefined()

      yield* TestClock.setTime(95)

      expect((yield* meters)(expired.quotaCheck)).toBe(true)

      const next = yield* makeQuotaReader(sql, noMeterSources, [thread])

      expect((yield* next('Claude')).quota?.usedPercent).toBe(70)
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  ))

test('a skipped account reaching its reset and an unavailable binding each require another read', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(ledger))
    const common = { provider: 'Codex', window: 300, observedAt: 0 }

    yield* observe({ ...common, account: 'work', usedPercent: 100, resetsAt: 100 })

    yield* observe({ ...common, account: 'other', usedPercent: 30, resetsAt: 500 })

    let order = ['work', 'other']

    const accounts = Effect.sync(() =>
      order.map((id) => ({ id, label: id, provider: 'Codex' as const })),
    )

    const sources = { ...noMeterSources, accounts }
    const meters = watchMeters(sources)
    const thread = ThreadId.make('unavailable')

    const open = Effect.flatMap(SqlClient.SqlClient, (sql) =>
      makeQuotaReader(sql, sources, [thread]),
    )

    yield* Effect.gen(function* () {
      const read = yield* open

      const selected = yield* read('Codex')

      expect(selected.quota?.usedPercent).toBe(30)

      yield* TestClock.setTime(99)

      expect((yield* meters)(selected.quotaCheck)).toBe(false)

      order = ['other', 'work']

      expect((yield* meters)(selected.quotaCheck)).toBe(true)

      order = ['work', 'other']

      expect((yield* meters)(selected.quotaCheck)).toBe(false)

      yield* TestClock.setTime(100)

      expect((yield* meters)(selected.quotaCheck)).toBe(true)

      const refreshed = yield* open

      const empty = yield* refreshed('Codex')

      expect(empty.quota).toBeUndefined()
      expect((yield* meters)(empty.quotaCheck)).toBe(false)

      const failed = yield* refreshed('Codex', thread)

      expect(failed.quota).toBeUndefined()
      expect((yield* meters)(failed.quotaCheck)).toBe(true)
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  ))
