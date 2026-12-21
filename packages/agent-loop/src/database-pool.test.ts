import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Queue, Result } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  serverDatabase,
  threadDatabaseReader,
  threadDatabaseWorkers,
  threadDatabaseWriter,
} from './thread-database.ts'
import { onTaskCommit, readOpenTaskRuns, readTaskProgress, ThreadStore } from './thread-store.ts'

const id = ThreadId.make('delayed')
const ended = { _tag: 'RunEnded', runId: RunId.make('one') } as const
const cancelled = { _tag: 'RunCancelled', runId: RunId.make('two') } as const

const heldWrite = Effect.fnUntraced(function* (filename: string) {
  const store = yield* ThreadStore
  using blocker = new Database(filename)

  blocker.run('BEGIN IMMEDIATE')

  const append = yield* Effect.forkChild(store.append(id, ended), { startImmediately: true })
  const empty = yield* Effect.forkChild(store.appendBatch(id, []), { startImmediately: true })

  const during = yield* store.read(id)
  const pending = append.pollUnsafe() === undefined
  const bypassed = empty.pollUnsafe() !== undefined

  blocker.run('COMMIT')

  const saved = yield* Fiber.join(append)

  return {
    during,
    pending,
    bypassed,
    empty: yield* Fiber.join(empty),
    sequence: saved.sequence,
    after: yield* store.read(id),
  }
})

const rejectedBatch = Effect.fnUntraced(function* (filename: string) {
  const store = yield* ThreadStore
  using other = new Database(filename)

  other.run(`CREATE TRIGGER reject_end BEFORE INSERT ON thread_events
    WHEN json_extract(NEW.payload, '$.runId') = 'two'
    BEGIN SELECT RAISE(ABORT, 'reject second event'); END`)

  const failed = yield* Effect.flip(store.appendBatch(id, [ended, cancelled]))
  const before = yield* store.read(id)

  other.run('DROP TRIGGER reject_end')

  const batch = yield* store.appendBatch(id, [ended, cancelled])

  return {
    operation: failed.operation,
    before: before.map((event) => event.sequence),
    sequences: batch.map((event) => event.sequence),
    after: (yield* store.read(id)).map((event) => event._tag),
  }
})

const snapshots = Effect.fnUntraced(function* (filename: string) {
  const writer = yield* SqlClient.SqlClient.pipe(Effect.provide(threadDatabaseWriter(filename)))
  const reader = yield* SqlClient.SqlClient.pipe(Effect.provide(threadDatabaseReader(filename)))
  const taken = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()

  yield* writer`CREATE TABLE sample (n INTEGER PRIMARY KEY)`

  yield* writer`INSERT INTO sample VALUES (1)`

  const read = reader`SELECT n FROM sample`.values

  const readSafe = read.pipe(Effect.provideService(SqlClient.SafeIntegers, true))

  const snapshot = yield* reader
    .withTransaction(
      Effect.gen(function* () {
        const initial = yield* read

        yield* Deferred.succeed(taken, undefined)

        yield* Deferred.await(resume)

        return [initial, yield* readSafe, yield* read]
      }),
    )
    .pipe(Effect.forkChild)

  yield* Deferred.await(taken)

  yield* writer.withTransaction(
    Effect.gen(function* () {
      yield* writer`UPDATE sample SET n = 2`

      yield* writer
        .withTransaction(
          writer`UPDATE sample SET n = 3`.pipe(Effect.andThen(Effect.fail('rollback'))),
        )
        .pipe(
          Effect.catchIf(
            (error) => error === 'rollback',
            () => Effect.void,
          ),
        )
    }),
  )

  const fresh = yield* read

  yield* Deferred.succeed(resume, undefined)

  const rejected = yield* Effect.result(reader`DELETE FROM sample`)

  return {
    pinned: yield* Fiber.join(snapshot),
    fresh,
    readonly: Result.isFailure(rejected),
    after: yield* read,
  }
})

const failedCommit = Effect.fnUntraced(function* (filename: string) {
  const writer = yield* SqlClient.SqlClient.pipe(Effect.provide(threadDatabaseWriter(filename)))

  yield* writer`PRAGMA foreign_keys = ON`

  yield* writer`CREATE TABLE parent (n INTEGER PRIMARY KEY)`

  yield* writer`CREATE TABLE child (n INTEGER REFERENCES parent(n) DEFERRABLE INITIALLY DEFERRED)`

  const failed = yield* Effect.flip(writer.withTransaction(writer`INSERT INTO child VALUES (2)`))

  yield* writer.withTransaction(writer`INSERT INTO parent VALUES (2)`)

  using other = new Database(filename)

  return {
    reason: failed.reason._tag,
    parents: other.query('SELECT n FROM parent').values(),
    children: other.query('SELECT n FROM child').values(),
  }
})

const terminateWriter = (worker: Worker) =>
  Effect.callback<void>((resume) => {
    worker.addEventListener('close', () => resume(Effect.void), { once: true })

    worker.terminate()
  })

const lostWriter = Effect.fnUntraced(function* (filename: string, writerWorker: Worker) {
  const writer = yield* SqlClient.SqlClient.pipe(Effect.provide(threadDatabaseWriter(filename)))

  const failed = yield* Effect.flip(
    writer.withTransaction(
      Effect.gen(function* () {
        yield* writer`INSERT INTO sample VALUES (4)`

        yield* terminateWriter(writerWorker)

        yield* writer`INSERT INTO sample VALUES (5)`
      }),
    ),
  )

  yield* writer.withTransaction(writer`INSERT INTO sample VALUES (6)`)

  using other = new Database(filename)

  return {
    reason: failed.reason._tag,
    values: other.query('SELECT n FROM sample ORDER BY n').values(),
  }
})

const idleWriter = Effect.fnUntraced(function* (worker: Worker) {
  const store = yield* ThreadStore
  const thread = ThreadId.make('idle-writer')

  yield* terminateWriter(worker)

  const append = yield* Effect.result(store.append(thread, ended))

  return {
    saved: Result.isSuccess(append),
    history: (yield* store.read(thread)).map((event) => event._tag),
  }
})

const taskCommit = Effect.fnUntraced(function* (filename: string) {
  const store = yield* ThreadStore
  const parent = ThreadId.make('coordinator')

  const task = {
    _tag: 'TaskDelegated',
    runId: ended.runId,
    toolCallId: ToolCallId.make('call'),
    task: 'Read the file',
    worker: ThreadId.make('worker'),
  } as const

  using db = new Database(filename)
  const observed: Array<unknown> = []
  const commits: Array<string> = []
  const storage = yield* serverDatabase(filename)

  if (!storage) {
    return yield* Effect.die('Missing database')
  }

  yield* storage.subscribeHistory(undefined, () => commits.push('workspace'))

  yield* storage.subscribeHistory(parent, () => commits.push('parent'))

  yield* storage.subscribeHistory(id, () => commits.push('unrelated'))

  yield* onTaskCommit(filename, () => {
    observed.push(db.query('SELECT thread_id FROM thread_open_task_runs').values())
  })

  db.run(`CREATE TRIGGER reject_stop BEFORE INSERT ON thread_events
    WHEN NEW.sequence = 2 BEGIN SELECT RAISE(ABORT, 'rollback'); END`)

  yield* Effect.flip(store.appendBatch(parent, [task, ended]))

  db.run('DROP TRIGGER reject_stop')

  yield* store.append(parent, task)

  const open = yield* readOpenTaskRuns(filename)

  yield* store.append(parent, ended)

  return { observed, open, commits, closed: yield* readOpenTaskRuns(filename) }
})

const cancelledTransaction = Effect.fnUntraced(function* (filename: string) {
  const writer = yield* SqlClient.SqlClient.pipe(Effect.provide(threadDatabaseWriter(filename)))
  const inserted = yield* Deferred.make<void>()

  const transaction = yield* writer
    .withTransaction(
      Effect.gen(function* () {
        yield* writer`INSERT INTO sample VALUES (7)`

        yield* Deferred.succeed(inserted, undefined)

        return yield* Effect.never
      }),
    )
    .pipe(Effect.forkChild)

  yield* Deferred.await(inserted)

  yield* Fiber.interrupt(transaction)

  yield* writer.withTransaction(writer`INSERT INTO sample VALUES (8)`)

  return yield* writer`SELECT n FROM sample WHERE n >= 7 ORDER BY n`.values
})

const missingReceipt = Effect.fnUntraced(function* (dropReply: () => void) {
  const store = yield* ThreadStore
  const thread = ThreadId.make('missing-receipt')

  dropReply()

  const failure = yield* Effect.flip(store.append(thread, ended))
  const before = yield* store.read(thread)
  const next = yield* store.append(thread, cancelled)
  const after = yield* store.read(thread)

  return {
    operation: failure.operation,
    before: before.map((event) => event._tag),
    next: next.sequence,
    after: after.map((event) => event._tag),
  }
})

const invalidBatch = Effect.fnUntraced(function* () {
  const store = yield* ThreadStore
  const thread = ThreadId.make('invalid-batch')

  const invalid = {
    _tag: 'ResponseEnded',
    runId: ended.runId,
    responseId: ResponseId.make('resp-1'),
    model: 'gpt-6.2-sol',
    usage: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  } as const

  const failed = yield* Effect.flip(store.appendBatch(thread, [ended, invalid]))
  const saved = yield* store.read(thread)

  return { operation: failed.operation, saved }
})

const fractionalTaskSequence = Effect.fnUntraced(function* (filename: string) {
  const worker = ThreadId.make('fractional-worker')

  using db = new Database(filename)

  db.run(
    'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)',
    [worker, 1.5, JSON.stringify(ended), 100],
  )

  const failed = yield* Effect.flip(readTaskProgress(filename, [worker]))

  db.run('DELETE FROM thread_events WHERE thread_id = ?', [worker])

  return failed.operation
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

  const writers = yield* Queue.unbounded<Worker>()
  let discardReply = false

  const workers = threadDatabaseWorkers(filename, (url, readonly) => {
    const worker = new Worker(url)

    if (!readonly) {
      worker.addEventListener('message', (event) => {
        if (discardReply) {
          discardReply = false

          event.stopImmediatePropagation()

          worker.terminate()
        }
      })

      Queue.offerUnsafe(writers, worker)
    }

    return worker
  })

  return yield* Effect.gen(function* () {
    const write = yield* heldWrite(filename)
    const batch = yield* rejectedBatch(filename)
    const readers = yield* snapshots(filename)
    const lost = yield* lostWriter(filename, yield* Queue.take(writers))
    const idle = yield* idleWriter(yield* Queue.take(writers))
    const commit = yield* failedCommit(filename)

    const tasks = yield* Effect.scoped(taskCommit(filename))
    const interrupted = yield* cancelledTransaction(filename)

    const lostReceipt = yield* missingReceipt(() => {
      discardReply = true
    })

    const schemaRejected = yield* invalidBatch()
    const fractionalTask = yield* fractionalTaskSequence(filename)

    return {
      write,
      batch,
      readers,
      commit,
      lost,
      idle,
      tasks,
      interrupted,
      lostReceipt,
      schemaRejected,
      fractionalTask,
    }
  }).pipe(Effect.provide(ThreadStore.sqlite(filename)), Effect.provide(workers))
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

test('a blocked append leaves reads and empty batches free, then commits once', () => {
  expect(observed.write).toEqual({
    during: [],
    pending: true,
    bypassed: true,
    empty: [],
    sequence: 1,
    after: [{ ...ended, sequence: 1, recordedAt: expect.any(Number) }],
  })
})

test('a rejected batch leaves no partial history or sequence gap', () => {
  expect(observed.batch).toEqual({
    operation: 'append',
    before: [1],
    sequences: [2, 3],
    after: ['RunEnded', 'RunEnded', 'RunCancelled'],
  })
})

test('a pinned snapshot allows a second reader to see only committed changes', () => {
  expect(observed.readers).toEqual({
    pinned: [[[1]], [[1n]], [[1]]],
    fresh: [[2]],
    readonly: true,
    after: [[2]],
  })
})

test('a failed commit cannot leak into the next transaction', () => {
  expect(observed.commit).toEqual({ reason: 'ConstraintError', parents: [[2]], children: [] })
})

test('losing the writer aborts its entire transaction and the next request gets a new worker', () => {
  expect(observed.lost).toEqual({ reason: 'ConnectionError', values: [[2], [6]] })
})

test('the first append after an idle writer exits commits once', () => {
  expect(observed.idle).toEqual({ saved: true, history: ['RunEnded'] })
})

test('task invalidation follows a successful commit, never a rolled-back batch', () => {
  expect(observed.tasks).toEqual({
    commits: ['workspace', 'parent', 'workspace', 'parent'],
    observed: [[['coordinator']]],
    open: [{ threadId: ThreadId.make('coordinator'), sequence: 1 }],
    closed: [],
  })
})

test('interrupting a transaction rolls back before releasing the writer', () => {
  expect(observed.interrupted).toEqual([[8]])
})

test('losing the reply after commit reports an uncertain append without replaying it', () => {
  expect(observed.lostReceipt).toEqual({
    operation: 'append',
    before: ['RunEnded'],
    next: 2,
    after: ['RunEnded', 'RunCancelled'],
  })
})

test('a schema-invalid worker append batch fails without committing any events', () => {
  expect(observed.schemaRejected).toEqual({ operation: 'append', saved: [] })
})

test('a fractional task sequence from the worker fails with a typed read error', () => {
  expect(observed.fractionalTask).toBe('read')
})
