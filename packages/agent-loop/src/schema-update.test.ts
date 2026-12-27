import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { closeSync, constants, openSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { pollUntil } from '../../tools/src/state-poll.test-utils.ts'
import { RequestPolicy } from './database-pool.ts'
import type { WorkerInbound } from './database-protocol.ts'
import { openEventDatabase } from './event-schema.ts'
import { ReadSavedHistory, ReportSchemaUpdate } from './schema-update.ts'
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

const savedNames = (filename: string, name: string) => {
  using db = new Database(filename, { readonly: true })

  return db.query('SELECT name FROM sqlite_schema WHERE name = ?').values(name)
}

const updateIndex = (filename: string) => savedNames(filename, 'thread_events_requests')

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
    Effect.provideService(RequestPolicy, { limitMs: 3000, interrupt: 'Wait' }),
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

const interruptOrdinary = Effect.fnUntraced(function* (filename: string) {
  const ordinary = holdStatement('SELECT 1 AS ordinary')

  return yield* Effect.gen(function* () {
    yield* openEventDatabase(filename)

    const reader = yield* SqlClient.SqlClient.pipe(Effect.provide(threadDatabaseReader(filename)))
    const request = yield* Effect.forkChild(reader`SELECT 1 AS ordinary`)

    yield* ordinary.reached

    yield* reader`SELECT 2 AS other`

    request.interruptUnsafe()

    yield* reader`SELECT 2 AS other`

    const waiting = request.pollUnsafe() === undefined

    yield* ordinary.release

    yield* Fiber.await(request)

    return waiting
  }).pipe(
    Effect.provide(
      threadDatabaseWorkers(filename, (url, readonly) =>
        readonly ? ordinary.start(url) : new Worker(url),
      ),
    ),
  )
})

const interruptUpdate = Effect.fnUntraced(function* (filename: string) {
  yield* saveEarlierHistory(filename)

  const child = Bun.spawn(
    [process.execPath, '--no-env-file', join(import.meta.dir, 'interrupted-update.fixture.ts')],
    {
      env: { ...process.env, HARNESS_DATABASE: filename },
      stdin: 'ignore',
      stdout: 'pipe',
      timeout: 20_000,
      killSignal: 'SIGKILL',
    },
  )

  const output = yield* Effect.promise(() => new Response(child.stdout).text())
  const code = yield* Effect.promise(() => child.exited)
  const index = updateIndex(filename)

  yield* openEventDatabase(filename).pipe(
    Effect.provide(threadDatabaseWorkers(filename)),
    Effect.scoped,
  )

  return { output, code, index, reopened: updateIndex(filename) }
})

const readsBefore = Effect.fnUntraced(function* (
  directory: string,
  kind: 'INDEX' | 'TRIGGER',
  name: string,
) {
  const fs = yield* FileSystem.FileSystem
  const filename = join(directory, `${name}.sqlite`)
  const alias = join(directory, `${name}.alias`)
  const reads = new Array<{ readonly file: string; readonly saved: Array<unknown> }>()

  yield* fs.symlink(filename, alias)

  const open = openEventDatabase(alias).pipe(
    Effect.provideService(ReadSavedHistory, (file) =>
      Effect.sync(() => {
        reads.push({ file: basename(file), saved: savedNames(file, name) })
      }),
    ),
    Effect.provide(threadDatabaseWorkers(filename)),
    Effect.scoped,
  )

  yield* open

  yield* open

  const unchanged = reads.splice(0)

  using db = new Database(filename)

  db.run(`DROP ${kind} ${name}`)

  yield* open

  return { unchanged, reads, saved: savedNames(filename, name) }
})

const makePipe = (pipe: string) => Effect.promise(() => Bun.$`mkfifo ${pipe}`.quiet())

const readWholeFile = Effect.fnUntraced(function* (pipe: string) {
  const read = yield* ReadSavedHistory

  yield* makePipe(pipe)

  const writer = yield* Effect.acquireRelease(
    Effect.sync(() => Bun.spawn(['sh', '-c', 'exec head -c 9000000 /dev/zero > "$0"', pipe])),
    (process) =>
      Effect.promise(() => {
        process.kill('SIGKILL')

        return process.exited
      }),
  )

  yield* read(pipe)

  return yield* Effect.promise(() => writer.exited)
}, Effect.scoped)

const succeeds = (action: () => void) =>
  Effect.sync(() => {
    try {
      action()

      return true
    } catch {
      return false
    }
  })

const stalledRead = Effect.fnUntraced(
  function* (pipe: string) {
    const read = yield* ReadSavedHistory

    yield* makePipe(pipe)

    const reading = yield* Effect.forkChild(read(pipe), { startImmediately: true })
    let writer = 0

    const connected = succeeds(() => {
      writer = openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)
    })

    yield* TestClock.withLive(pollUntil(connected, (open) => open))

    yield* Effect.addFinalizer(() => Effect.sync(() => closeSync(writer)))

    yield* TestClock.adjust('29 seconds')

    const during = reading.pollUnsafe() === undefined

    yield* TestClock.adjust('1 second')

    const { _tag } = yield* Fiber.await(reading)

    yield* TestClock.withLive(
      pollUntil(
        succeeds(() => writeSync(writer, 'x')),
        (reachable) => !reachable,
      ),
    )

    return { during, after: _tag }
  },
  Effect.provide(TestClock.layer()),
  Effect.scoped,
)

const reportDuringRead = Effect.fnUntraced(function* (filename: string) {
  const reading = yield* Deferred.make<void>()
  const finish = yield* Deferred.make<void>()
  const reports = new Array<boolean>()

  yield* saveEarlierHistory(filename)

  const open = yield* openEventDatabase(filename).pipe(
    Effect.provideService(ReportSchemaUpdate, (updating) =>
      Effect.sync(() => {
        reports.push(updating)
      }),
    ),
    Effect.provideService(ReadSavedHistory, () =>
      Effect.andThen(Deferred.succeed(reading, undefined), Deferred.await(finish)),
    ),
    Effect.provide(threadDatabaseWorkers(filename)),
    Effect.scoped,
    Effect.forkChild,
  )

  yield* Deferred.await(reading)

  yield* TestClock.adjust('1 second')

  const during = { reports: [...reports], index: updateIndex(filename) }

  yield* Deferred.succeed(finish, undefined)

  yield* Fiber.join(open)

  return { during, after: { reports, index: updateIndex(filename) } }
}, Effect.provide(TestClock.layer()))

const replaceOutdatedIndex = Effect.fnUntraced(function* (filename: string) {
  const reads = new Array<Array<unknown>>()

  const columns = () => {
    using db = new Database(filename, { readonly: true })

    return db
      .query("SELECT name FROM pragma_index_info('thread_events_worker_progress_case')")
      .values()
  }

  yield* openEventDatabase(filename).pipe(
    Effect.provide(threadDatabaseWorkers(filename)),
    Effect.scoped,
  )

  using db = new Database(filename)

  db.run('DROP INDEX thread_events_worker_progress_case')

  db.run('CREATE INDEX thread_events_worker_progress_case ON thread_events (thread_id, sequence)')

  yield* openEventDatabase(filename).pipe(
    Effect.provideService(ReadSavedHistory, () =>
      Effect.sync(() => {
        reads.push(columns())
      }),
    ),
    Effect.provide(threadDatabaseWorkers(filename)),
    Effect.scoped,
  )

  return { reads, after: columns() }
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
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
      waiting: interruptOrdinary(join(directory, 'ordinary.sqlite')),
      interrupted: interruptUpdate(join(directory, 'interrupted.sqlite')),
      created: slowOpen(join(directory, 'created.sqlite'), 'release'),
      retried,
      indexes: Effect.forEach(
        [
          'thread_events_requests',
          'thread_events_workspace_waits',
          'thread_events_cell_lifecycle_case',
        ],
        (name) => readsBefore(directory, 'INDEX', name),
      ),
      accepted: readsBefore(directory, 'INDEX', 'thread_events_accepted_run'),
      trigger: readsBefore(directory, 'TRIGGER', 'thread_cell_values_delete'),
      written: readWholeFile(join(directory, 'pipe')),
      stalled: stalledRead(join(directory, 'stalled')),
      reported: reportDuringRead(join(directory, 'reported.sqlite')),
      outdated: replaceOutdatedIndex(join(directory, 'outdated.sqlite')),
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

test('interrupting an ordinary request waits for its reply', () => {
  expect(observed.waiting).toBe(true)
})

test('interrupting an update stops a busy statement and leaves the update to the next open', () => {
  expect(observed.interrupted).toEqual({
    output: 'interrupted\n',
    code: 0,
    index: [],
    reopened: current,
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

const updated = (name: string) => ({
  unchanged: [],
  reads: [{ file: `${name}.sqlite`, saved: [] }],
  saved: [[name]],
})

test('an update that builds an event index first reads the saved history, once', () => {
  expect(observed.accepted).toEqual(updated('thread_events_accepted_run'))

  expect(observed.indexes).toEqual([
    updated('thread_events_requests'),
    updated('thread_events_workspace_waits'),
    updated('thread_events_cell_lifecycle_case'),
  ])
})

test('a new database, a current schema and an update without an index read nothing first', () => {
  expect(observed.trigger).toEqual({
    unchanged: [],
    reads: [],
    saved: [['thread_cell_values_delete']],
  })
})

test('reading the saved history reaches the end of the file', () => {
  expect(observed.written).toBe(0)
})

test('a read that stalls is stopped after its limit and does not fail', () => {
  expect(observed.stalled).toEqual({ during: true, after: 'Success' })
})

test('an update is reported while it still reads the saved history', () => {
  expect(observed.reported).toEqual({
    during: { reports: [true], index: [] },
    after: { reports: [true, false], index: current },
  })
})

test('an update that replaces an outdated event index first reads the saved history', () => {
  expect(observed.outdated).toEqual({
    reads: [[['thread_id'], ['sequence']]],
    after: [['thread_id'], ['sequence'], [null], ['payload']],
  })
})
