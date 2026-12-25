import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem, Queue } from 'effect'
import { Reactivity } from 'effect/reactivity'
import type { SqlError } from 'effect/sql/SqlError'

import { databasePool } from './database-pool.ts'
import type { WorkerResponse } from './database-protocol.ts'
import { coalesceQueuedRead } from './queued-database-read.ts'
import { makeReaderAdmission, ReaderPriority } from './reader-admission.ts'
import { ThreadStore } from './thread-store.ts'

const start = Effect.forkChild({ startImmediately: true })

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const parent = ThreadId.make('parent')

  yield* Effect.gen(function* () {
    const store = yield* ThreadStore

    yield* store.append(parent, {
      _tag: 'TaskDelegated',
      runId: RunId.make('run'),
      toolCallId: ToolCallId.make('call'),
      task: 'Read the file',
      worker: ThreadId.make('worker'),
    })
  }).pipe(Effect.provide(ThreadStore.sqlite(filename)))

  using external = new Database(filename)

  external.exec(`
    CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER, project TEXT, coordinator TEXT, archived_at INTEGER, title TEXT, pinned_at INTEGER
    );
    INSERT INTO threads (id, cwd, model, thinking, read_sequence) VALUES ('parent', '/repo', 'gpt-6.2-sol', 'medium', 0);
  `)

  const replies = yield* Queue.unbounded<() => void>()
  let hold: 'WorkspaceSnapshot' | 'TaskProgress' | undefined

  const pool = yield* databasePool(filename, true, (url) => {
    const worker = new Worker(url)

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      if (event.data._tag === hold) {
        hold = undefined

        event.stopImmediatePropagation()

        Queue.offerUnsafe(replies, () => {
          worker.dispatchEvent(new MessageEvent('message', { data: event.data }))
        })
      }
    })

    return worker
  })

  yield* pool.sql.reserve

  const acrossWrite = Effect.fnUntraced(function* <A>(
    tag: 'WorkspaceSnapshot' | 'TaskProgress',
    read: () => Effect.Effect<A, SqlError>,
    write: () => void,
  ) {
    hold = tag

    const [first, second] = yield* Effect.gen(function* () {
      yield* pool.sql.reserve

      const cancelled = yield* start(read())
      const one = yield* start(read())
      const two = yield* start(read())

      yield* Fiber.interrupt(cancelled)

      return [one, two] as const
    }).pipe(Effect.scoped)

    const deliver = yield* Queue.take(replies)

    const later = yield* Effect.sync(write).pipe(
      Effect.andThen(() => start(read())),
      Effect.ensuring(Effect.sync(deliver)),
    )

    return yield* Fiber.joinAll([first, second, later])
  })

  const workspace = yield* acrossWrite('WorkspaceSnapshot', pool.workspaceSnapshot, () => {
    external.run("UPDATE threads SET read_sequence = 1 WHERE id = 'parent'")
  })

  const open = yield* acrossWrite(
    'TaskProgress',
    () => pool.taskProgress(null),
    () => {
      external.run(
        'INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES (?, ?, ?, ?)',
        [parent, 2, JSON.stringify({ _tag: 'RunEnded', runId: 'run' }), 100],
      )
    },
  )

  return { workspace: workspace.map((snapshot) => snapshot?.rows[0]?.readSequence), open }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await scenario.pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, Reactivity.layer]),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

test('queued snapshots share a read but a caller arriving after an external commit sees fresh data', () => {
  expect(observed.workspace).toEqual([0, 0, 1])
})

test('queued open-task reads share only until dispatch', () => {
  expect(observed.open).toEqual([
    [{ threadId: ThreadId.make('parent'), sequence: 1 }],
    [{ threadId: ThreadId.make('parent'), sequence: 1 }],
    [],
  ])
})

test('the last cancellation abandons checkout and a new caller starts fresh', () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const abandoned = yield* Deferred.make<void>()
    let waiting = true

    const lease = Effect.suspend(() =>
      waiting
        ? Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(abandoned, undefined)),
          )
        : Effect.succeed(42),
    )

    const read = yield* coalesceQueuedRead(lease, Effect.succeed)
    const first = yield* start(read)
    const second = yield* start(read)

    yield* Deferred.await(started)

    yield* Fiber.interrupt(first)

    expect(yield* Deferred.isDone(abandoned)).toBe(false)

    yield* Fiber.interrupt(second)

    expect(yield* Deferred.isDone(abandoned)).toBe(true)

    waiting = false

    expect(yield* read).toBe(42)
  }).pipe(Effect.timeout('30 seconds'), Effect.runPromise))

test('a rejected workspace group dispatches nothing and a later caller gets a fresh lease', () =>
  Effect.gen(function* () {
    const acquire = makeReaderAdmission(1).pipe(Effect.provideService(ReaderPriority, 'Workspace'))
    let reads = 0
    const read = yield* coalesceQueuedRead(acquire, () => Effect.sync(() => ++reads))

    const waiting = yield* Effect.gen(function* () {
      yield* acquire

      const queued = yield* Effect.replicateEffect(start(Effect.scoped(acquire)), 64)
      const group = yield* Effect.replicateEffect(start(Effect.flip(read)), 3)
      const errors = yield* Fiber.joinAll(group)

      expect(errors.map((error) => error.reason._tag)).toEqual([
        'LockTimeoutError',
        'LockTimeoutError',
        'LockTimeoutError',
      ])

      expect(reads).toBe(0)

      return queued
    }).pipe(Effect.scoped)

    yield* Fiber.joinAll(waiting)

    expect(yield* read).toBe(1)
  }).pipe(Effect.timeout('10 seconds'), Effect.runPromise))
