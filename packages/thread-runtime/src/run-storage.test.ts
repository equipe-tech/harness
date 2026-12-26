import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { AttachmentStore } from '@harness/agent-loop/attachment-store'
import { QuotaLedger, quotaTableExists } from '@harness/agent-loop/quota-ledger'
import {
  threadDatabaseWorkers,
  threadDatabaseWriter,
  ThreadReadPolicy,
} from '@harness/agent-loop/thread-database'
import { Context, Data, Deferred, Effect, Fiber, FileSystem, Layer } from 'effect'
import { SqlClient, Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { RunObserver } from './run-observation.ts'
import { attachmentStorage, onDemand, quotaStorage } from './run-storage.ts'

class Opened extends Context.Service<
  Opened,
  { readonly policy: string; readonly observed: boolean }
>()('Opened') {}

class OpenFailed extends Data.TaggedError('OpenFailed') {}

const image = {
  name: 'dock.png',
  mediaType: 'image/png',
  bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
}

test('a run retries quota storage after a failed open and keeps later limits visible', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    const context = yield* Layer.build(
      Layer.merge(quotaStorage(filename), threadDatabaseWriter(filename)).pipe(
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

test('a later cell image sweeps abandoned uploads without reopening the attachment store', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const directory = `${filename}.attachments`
    const stage = join(directory, '.upload-stale')
    const recent = join(directory, '.upload-recent')

    yield* fs.makeDirectory(stage, { recursive: true })

    yield* fs.utimes(stage, new Date(0), new Date(0))

    yield* TestClock.setTime(30 * 60 * 1000)

    const context = yield* Layer.build(attachmentStorage(filename))
    const attachments = Context.get(context, AttachmentStore)
    const saved = yield* attachments.saveCellImage(image)

    expect(yield* fs.exists(stage)).toBe(true)

    yield* TestClock.adjust('45 minutes')

    yield* attachments.saveCellImage(image)

    expect(yield* fs.exists(stage)).toBe(true)

    yield* TestClock.adjust('15 minutes')

    yield* fs.makeDirectory(recent)

    const now = new Date(90 * 60 * 1000)

    yield* fs.utimes(recent, now, now)

    expect(yield* attachments.saveCellImage(image)).toEqual(saved)
    expect(yield* fs.exists(stage)).toBe(false)
    expect(yield* fs.exists(recent)).toBe(true)
    expect(yield* attachments.read(saved)).toEqual(image.bytes)
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, TestClock.layer()]),
    Effect.runPromise,
  ))

test('attachments recover in the same environment after a failed open and after losing their table', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    const context = yield* Layer.build(
      Layer.merge(attachmentStorage(filename), threadDatabaseWriter(filename)),
    )

    const sql = Context.get(context, SqlClient.SqlClient)
    const attachments = Context.get(context, AttachmentStore)
    const directory = `${filename}.attachments`

    yield* sql`SELECT 1 FROM sqlite_schema`

    yield* fs.writeFileString(directory, 'blocked')

    expect(yield* Effect.flip(attachments.upload(image))).toMatchObject({
      reason: 'AttachmentStoreUnavailable',
    })

    yield* fs.remove(directory)

    const saved = yield* attachments.upload(image)

    expect(yield* attachments.read(saved)).toEqual(image.bytes)

    const reading = yield* Deferred.make<void>()
    const resume = yield* Deferred.make<void>()

    const old = yield* attachments.find(saved.id).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as(statement),
        ),
      ),
      Effect.flip,
      Effect.forkChild,
    )

    yield* Deferred.await(reading)

    yield* sql`DROP TABLE attachment_uploads`

    expect(yield* Effect.flip(attachments.find(saved.id))).toMatchObject({
      reason: 'AttachmentStoreUnavailable',
    })

    expect(yield* Effect.flip(attachments.find(saved.id))).toMatchObject({
      reason: 'UnknownAttachment',
    })

    expect(yield* attachments.upload(image)).toEqual(saved)

    yield* sql`ALTER TABLE attachment_uploads RENAME TO restoring`

    yield* Deferred.succeed(resume, undefined)

    expect((yield* Fiber.join(old)).reason).toBe('AttachmentStoreUnavailable')

    yield* sql`ALTER TABLE restoring RENAME TO attachment_uploads`

    const queries: Array<string> = []

    const restored = yield* attachments.find(saved.id).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        queries.push(statement.compile()[0].trim().split(' ')[0] ?? '')

        return Effect.succeed(statement)
      }),
    )

    expect(restored).toEqual(saved)
    expect(queries).toEqual(['SELECT'])
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a failed open releases its resources before the retry, which stays open with the environment', () => {
  const log: Array<string> = []
  let attempt = 0

  const layer = Layer.effect(
    Opened,
    Effect.gen(function* () {
      const name = `open ${++attempt}`

      yield* Effect.acquireRelease(
        Effect.sync(() => log.push(name)),
        () => Effect.sync(() => log.push(`close ${name}`)),
      )

      return attempt === 1
        ? yield* new OpenFailed()
        : { policy: (yield* ThreadReadPolicy)(), observed: false }
    }),
  )

  return Effect.gen(function* () {
    const open = yield* onDemand(Opened, layer)

    expect(log).toEqual([])
    expect(yield* Effect.flip(open)).toBeInstanceOf(OpenFailed)
    expect(log).toEqual(['open 1', 'close open 1'])

    const first = yield* open

    expect(yield* open).toBe(first)
    expect(log).toEqual(['open 1', 'close open 1', 'open 2'])
  }).pipe(
    Effect.scoped,
    Effect.andThen(
      Effect.sync(() => expect(log).toEqual(['open 1', 'close open 1', 'open 2', 'close open 2'])),
    ),
    Effect.provide(BunFileSystem.layer),
    Effect.runPromise,
  )
})

test('the first open waits like the run that needs it without seeing the services of that run', () =>
  Effect.gen(function* () {
    const open = yield* onDemand(
      Opened,
      Layer.effect(
        Opened,
        Effect.gen(function* () {
          const observer = yield* Effect.serviceOption(RunObserver)

          return { policy: (yield* ThreadReadPolicy)(), observed: observer._tag === 'Some' }
        }),
      ),
    )

    expect(
      yield* open.pipe(
        Effect.provideService(ThreadReadPolicy, () => 'Wait'),
        Effect.provideService(RunObserver, () => undefined),
      ),
    ).toEqual({ policy: 'Wait', observed: false })
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
