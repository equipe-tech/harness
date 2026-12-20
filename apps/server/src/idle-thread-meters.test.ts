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

test('a skipped account reaching its reset and an unavailable binding each require another read', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const ledger = yield* Layer.build(QuotaLedger.sqlite(filename))
    const { observe } = yield* QuotaLedger.pipe(Effect.provide(ledger))
    const common = { provider: 'Codex', window: 300, observedAt: 0 }

    yield* observe({ ...common, account: 'work', usedPercent: 100, resetsAt: 100 })

    yield* observe({ ...common, account: 'other', usedPercent: 30, resetsAt: 500 })

    const accounts = Effect.succeed(
      ['work', 'other'].map((id) => ({ id, label: id, provider: 'Codex' as const })),
    )

    const meters = watchMeters({ ...noMeterSources, accounts })
    const thread = ThreadId.make('unavailable')

    const open = Effect.flatMap(SqlClient.SqlClient, (sql) =>
      makeQuotaReader(sql, meters.sources, [thread]),
    )

    yield* Effect.gen(function* () {
      const read = yield* open

      expect((yield* read('Codex'))?.usedPercent).toBe(30)

      yield* TestClock.setTime(99)

      expect(yield* meters.refresh).toBe(false)

      yield* TestClock.setTime(100)

      expect(yield* meters.refresh).toBe(true)

      meters.reset()

      const refreshed = yield* open

      expect(yield* refreshed('Codex')).toBeUndefined()
      expect(yield* meters.refresh).toBe(false)

      expect(yield* refreshed('Codex', thread)).toBeUndefined()
      expect(yield* meters.refresh).toBe(true)
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readonly: true })))
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  ))
