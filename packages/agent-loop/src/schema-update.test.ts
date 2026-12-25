import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { RequestLimit } from './database-pool.ts'
import type { WorkerInbound } from './database-protocol.ts'
import { openEventDatabase } from './event-schema.ts'
import { ReportSchemaUpdate } from './schema-update.ts'
import { threadDatabaseReader, threadDatabaseWorkers } from './thread-database.ts'

const holdStatement = (fragment: string) => {
  const reached = Deferred.makeUnsafe<void>()
  let release: (() => void) | undefined
  let lose: (() => void) | undefined

  return {
    reached: Deferred.await(reached),
    release: Effect.sync(() => release?.()),
    lose: Effect.sync(() => lose?.()),
    start: (url: URL) => {
      class HeldWorker extends Worker {
        override postMessage(message: WorkerInbound) {
          if (message._tag === 'Query' && message.text.includes(fragment)) {
            release = () => super.postMessage(message)

            lose = () => this.terminate()

            Deferred.doneUnsafe(reached, Effect.void)
          } else {
            super.postMessage(message)
          }
        }
      }

      return new HeldWorker(url)
    },
  }
}

const holdMigration = () => holdStatement('CREATE INDEX IF NOT EXISTS thread_events_requests')

const updateIndex = (filename: string) => {
  using db = new Database(filename, { readonly: true })

  return db.query("SELECT name FROM sqlite_schema WHERE name = 'thread_events_requests'").values()
}

const saveEarlierHistory = Effect.fnUntraced(function* (filename: string) {
  yield* openEventDatabase(filename).pipe(
    Effect.provide(threadDatabaseWorkers(filename)),
    Effect.scoped,
  )

  using db = new Database(filename)

  db.run('DROP INDEX thread_events_requests')
})

const outlastRequestLimit = Effect.fnUntraced(function* (filename: string) {
  const migration = holdMigration()
  const ordinary = holdStatement('SELECT 1 AS ordinary')

  yield* saveEarlierHistory(filename)

  return yield* Effect.gen(function* () {
    const update = yield* openEventDatabase(filename).pipe(Effect.exit, Effect.forkChild)

    yield* migration.reached

    const reader = yield* SqlClient.SqlClient.pipe(Effect.provide(threadDatabaseReader(filename)))
    const failure = yield* Effect.flip(reader`SELECT 1 AS ordinary`)

    yield* migration.release

    const { _tag } = yield* Fiber.join(update)

    return { ordinary: failure.reason._tag, update: _tag, index: updateIndex(filename) }
  }).pipe(
    Effect.provideService(RequestLimit, 3000),
    Effect.provide(
      threadDatabaseWorkers(filename, (url, readonly) =>
        (readonly ? ordinary : migration).start(url),
      ),
    ),
  )
})

const slowOpen = Effect.fnUntraced(function* (filename: string, outcome: 'release' | 'lose') {
  const migration = holdMigration()
  const reports = new Array<boolean>()

  const open = yield* openEventDatabase(filename).pipe(
    Effect.provideService(ReportSchemaUpdate, (updating) =>
      Effect.sync(() => {
        reports.push(updating)
      }),
    ),
    Effect.provide(
      threadDatabaseWorkers(filename, (url, readonly) =>
        readonly ? new Worker(url) : migration.start(url),
      ),
    ),
    Effect.scoped,
    Effect.exit,
    Effect.forkChild,
  )

  yield* migration.reached

  yield* TestClock.adjust('1 minute')

  const during = [...reports]

  yield* migration[outcome]

  const { _tag } = yield* Fiber.join(open)

  return { _tag, during, after: reports, index: updateIndex(filename) }
}, Effect.provide(TestClock.layer()))

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const saved = join(directory, 'saved.sqlite')

  const retried = Effect.gen(function* () {
    yield* saveEarlierHistory(saved)

    return {
      failed: yield* slowOpen(saved, 'lose'),
      updated: yield* slowOpen(saved, 'release'),
    }
  })

  return yield* Effect.all(
    {
      limits: outlastRequestLimit(join(directory, 'limits.sqlite')),
      created: slowOpen(join(directory, 'created.sqlite'), 'release'),
      retried,
    },
    { concurrency: 'unbounded' },
  )
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
}, 35_000)

const current = [['thread_events_requests']]

test('a schema update outlasts the limit that ends an ordinary request', () => {
  expect(observed.limits).toEqual({
    ordinary: 'ConnectionError',
    update: 'Success',
    index: current,
  })
})

test('creating a new database reports no update, even when it is slow', () => {
  expect(observed.created).toEqual({ _tag: 'Success', during: [], after: [], index: current })
})

test('a failed update reports its end and keeps the saved schema', () => {
  expect(observed.retried.failed).toEqual({
    _tag: 'Failure',
    during: [true],
    after: [true, false],
    index: [],
  })
})

test('a slow update reports its start and end, even after an earlier attempt failed', () => {
  expect(observed.retried.updated).toEqual({
    _tag: 'Success',
    during: [true],
    after: [true, false],
    index: current,
  })
})
