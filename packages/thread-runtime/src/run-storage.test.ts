import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { QuotaLedger, quotaTableExists } from '@harness/agent-loop/quota-ledger'
import { threadDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { Context, Effect, FileSystem, Layer } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { imageAttachment, imageUpload } from '../../agent-loop/src/attachment.fixture.ts'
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

test('opens attachments and quotas independently on first use within a run', async () => {
  await Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const filename = join(directory, 'threads.sqlite')
    const stale = join(directory, 'threads.sqlite.attachments', '.upload-stale')

    yield* TestClock.setTime(5_000_000)

    yield* fs.makeDirectory(stale, { recursive: true, mode: 0o700 })

    yield* fs.utimes(stale, new Date(0), new Date(0))

    const workers = yield* Layer.build(threadDatabaseWorkers(filename))

    const open = Layer.build(
      Layer.merge(runStorage(filename), threadDatabaseWriter(filename)),
    ).pipe(Effect.provideContext(workers))

    const context = yield* open
    const sql = Context.get(context, SqlClient.SqlClient)
    const quotaExists = quotaTableExists(sql)
    const attachments = Context.get(context, AttachmentStore)
    const ledger = Context.get(context, QuotaLedger)

    expect(yield* fs.exists(stale)).toBe(true)
    expect(yield* quotaExists).toBe(false)

    const image = yield* attachments.upload(imageUpload)

    expect(image).toEqual(imageAttachment)
    expect(yield* fs.exists(stale)).toBe(false)
    expect(yield* quotaExists).toBe(false)

    yield* fs.makeDirectory(stale)

    yield* fs.utimes(stale, new Date(0), new Date(0))

    expect(yield* attachments.find(image.id)).toEqual(imageAttachment)
    expect(yield* attachments.read(image)).toEqual(new Uint8Array(imageUpload.bytes))

    yield* ledger.observe({
      provider: 'fixture',
      account: 'first',
      window: 300,
      usedPercent: 100,
      resetsAt: 5_100_000,
      observedAt: 5_000_000,
    })

    expect(yield* quotaExists).toBe(true)
    expect(yield* ledger.limited('fixture', 'test')).toEqual(new Set(['first']))
    expect(yield* fs.exists(stale)).toBe(true)

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE provider_quota SET used_percent = 0`

        expect(yield* ledger.limited('fixture', 'test')).toEqual(new Set())
      }),
    )

    const next = yield* open

    expect(yield* fs.exists(stale)).toBe(true)
    expect(yield* Context.get(next, AttachmentStore).find(image.id)).toEqual(imageAttachment)
    expect(yield* fs.exists(stale)).toBe(false)
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  )
})
