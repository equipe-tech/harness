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
    CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER);
    INSERT INTO threads VALUES ('parent', '/repo', 'gpt-6.2-sol', 'medium', 0);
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

  const filtered = yield* acrossWrite(
    'TaskProgress',
    () => pool.taskProgress([parent]),
    () => {
      external.run("DELETE FROM thread_events WHERE thread_id = 'parent'")
    },
  )

  return { workspace: workspace.map((snapshot) => snapshot?.rows[0]?.readSequence), open, filtered }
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

test('equal filtered task reads stay independent even while queued', () => {
  expect(observed.filtered).toEqual([[{ threadId: ThreadId.make('parent'), sequence: 2 }], [], []])
})

test('the group is already closed when the worker method is invoked', () =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const reentrant: Array<Fiber.Fiber<number, SqlError>> = []
    let version = 1

    const read: Effect.Effect<number, SqlError> = yield* coalesceQueuedRead(
      Effect.sync(() => version),
      (snapshot) => {
        if (snapshot === 1) {
          version = 2

          reentrant.push(Fiber.runIn(Effect.runFork(read), scope))
        }

        return Effect.succeed(snapshot)
      },
    )

    expect(yield* read).toBe(1)

    expect(yield* Fiber.joinAll(reentrant)).toEqual([2])
  }).pipe(Effect.scoped, Effect.timeout('30 seconds'), Effect.runPromise))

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

test('shares a ready reader across a concurrent burst without reusing a settled result', () =>
  Effect.gen(function* () {
    let dispatches = 0

    const read = yield* coalesceQueuedRead(Effect.void, () => Effect.succeed(++dispatches))

    expect(yield* Effect.replicateEffect(read, 4, { concurrency: 4 })).toEqual([1, 1, 1, 1])

    expect(yield* read).toBe(2)
  }).pipe(Effect.runPromise))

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
