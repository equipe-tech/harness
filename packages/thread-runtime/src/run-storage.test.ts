import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { QuotaLedger, quotaTableExists } from '@harness/agent-loop/quota-ledger'
import { threadDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { Context, Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { runStorage } from './run-storage.ts'

test('a run retries quota storage after a failed open and keeps later limits visible', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    const context = yield* Layer.build(
      Layer.merge(runStorage(filename), threadDatabaseWriter(filename)).pipe(
        Layer.provide(threadDatabaseWorkers(filename)),
      ),
    )

    const sql = Context.get(context, SqlClient.SqlClient)
    const ledger = Context.get(context, QuotaLedger)

    yield* sql`CREATE VIEW provider_quota AS SELECT 1`

    expect(yield* ledger.limited('fixture', 'test')).toEqual(new Set())
    expect(yield* quotaTableExists(sql)).toBe(false)

    yield* sql`DROP VIEW provider_quota`

    yield* ledger.observe({
      provider: 'fixture',
      account: 'recovered',
      window: 300,
      usedPercent: 100,
      resetsAt: 100_000,
      observedAt: 0,
    })

    expect(yield* ledger.limited('fixture', 'test')).toEqual(new Set(['recovered']))

    expect(yield* sql`SELECT account, used_percent FROM provider_quota`).toEqual([
      { account: 'recovered', used_percent: 100 },
    ])

    yield* sql`DROP TABLE provider_quota`

    expect((yield* Effect.flip(ledger.limited('fixture', 'test')))._tag).toBe('SqlError')
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  ))
