import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Exit, Fiber, FileSystem, Scheduler, Scope } from 'effect'
import { Reactivity } from 'effect/reactivity'

import { databasePool } from './database-pool.ts'
import type { WorkerResponse } from './database-protocol.ts'
import { makeReaderAdmission, ReaderPriority } from './reader-admission.ts'

const start = Effect.forkChild({ startImmediately: true })

test('commands pass detail and workspace reads, then tasks and maintenance proceed in FIFO order', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'admission.sqlite')
    const writer = yield* databasePool(filename, false)

    yield* writer.sql`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, model TEXT, thinking TEXT, read_sequence INTEGER)`

    const pool = yield* databasePool(filename, true)
    const order: Array<string> = []

    const run = <A, E>(name: string, read: Effect.Effect<A, E>) =>
      start(Effect.tap(read, () => Effect.sync(() => order.push(name))))

    yield* pool.sql.reserve

    const jobs = yield* Effect.gen(function* () {
      yield* pool.sql.reserve

      const all = yield* run('all', pool.taskProgress(null))
      const filtered = yield* run('filtered', pool.taskProgress([ThreadId.make('one')]))
      const snapshot = yield* run('workspace', pool.workspaceSnapshot())

      yield* Effect.yieldNow

      const detail = yield* run('thread', pool.sql`SELECT 1`)

      const submit = yield* run(
        'submit',
        pool.sql`SELECT 2`.pipe(Effect.provideService(ReaderPriority, 'Command')),
      )

      const cancel = yield* run(
        'cancel',
        pool.sql`SELECT 3`.pipe(Effect.provideService(ReaderPriority, 'Command')),
      )

      const abandoned = yield* run('obsolete', pool.sql`SELECT 4`)

      yield* Fiber.interrupt(abandoned)

      yield* writer.sql`INSERT INTO threads VALUES ('one','/a','model','medium',0)`

      return [all, filtered, snapshot, detail, submit, cancel] as const
    }).pipe(Effect.scoped)

    yield* Fiber.joinAll(jobs)

    expect(order).toEqual(['submit', 'cancel', 'thread', 'workspace', 'filtered', 'all'])
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, Reactivity.layer]),
    Effect.timeout('15 seconds'),
    Effect.runPromise,
  ))

test('the oldest maintenance read runs after seven overtakes even under continuous command pressure', () =>
  Effect.gen(function* () {
    const acquire = makeReaderAdmission(1)
    const order: Array<number> = []

    const queue = (id: number) =>
      acquire.pipe(
        Effect.provideService(ReaderPriority, id === 0 ? 'Maintenance' : 'Command'),
        Effect.andThen(Effect.sync(() => order.push(id))),
        Effect.scoped,
        start,
      )

    const pending = yield* Effect.gen(function* () {
      yield* acquire

      return yield* Effect.forEach(
        Array.from({ length: 11 }, (_, i) => i),
        queue,
      )
    }).pipe(Effect.scoped)

    yield* Fiber.joinAll(pending)

    expect(order).toEqual([1, 2, 3, 4, 5, 6, 7, 0, 8, 9, 10])
  }).pipe(Effect.timeout('10 seconds'), Effect.runPromise))

test('a saturated class rejects excess work, cancellation frees its slot and other classes still enter', () =>
  Effect.gen(function* () {
    const acquire = makeReaderAdmission(1)
    const tasks = acquire.pipe(Effect.provideService(ReaderPriority, 'Tasks'), Effect.scoped)
    const ready = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const holder = yield* start(
      acquire.pipe(
        Effect.andThen(Deferred.succeed(ready, undefined)),
        Effect.andThen(Deferred.await(release)),
        Effect.scoped,
      ),
    )

    yield* Deferred.await(ready)

    const abandoned = yield* start(tasks)
    const waiting = yield* Effect.replicateEffect(start(tasks), 63)

    const rejected = yield* Effect.flip(tasks)

    expect(rejected.reason._tag).toBe('LockTimeoutError')

    yield* Fiber.interrupt(abandoned)

    const replacement = yield* start(tasks)
    const detail = yield* start(Effect.scoped(acquire))

    yield* Deferred.succeed(release, undefined)

    yield* Fiber.joinAll([holder, detail, replacement, ...waiting])

    yield* Effect.scoped(acquire)
  }).pipe(Effect.timeout('10 seconds'), Effect.runPromise))

test('interrupting a selected waiter passes the released permit to its successor', () =>
  Effect.gen(function* () {
    const acquire = makeReaderAdmission(1)
    const owner = yield* Scope.make()

    yield* Scope.provide(acquire, owner)

    const read = Effect.scoped(acquire)
    let pause = false
    const scheduler = new Scheduler.MixedScheduler()

    scheduler.shouldYield = () => {
      const result = pause

      pause = false

      return result
    }

    const selected = yield* start(read.pipe(Effect.provideService(Scheduler.Scheduler, scheduler)))
    const next = yield* start(read)

    pause = true

    yield* Scope.close(owner, Exit.void)

    expect(pause).toBe(false)
    expect(next.pollUnsafe()).toBeUndefined()

    yield* Fiber.interrupt(selected)

    expect(Exit.isFailure(yield* Fiber.await(selected))).toBe(true)

    expect(next.pollUnsafe()?._tag).toBe('Success')
  }).pipe(Effect.timeout('10 seconds'), Effect.runPromise))

test('a dead leased reader releases its permit to the queued command before tasks', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'replacement.sqlite')
    const writer = yield* databasePool(filename, false)

    yield* writer.sql`CREATE TABLE probe (id INTEGER PRIMARY KEY)`

    const busy = yield* Deferred.make<Worker>()
    let armed = true

    const pool = yield* databasePool(filename, true, (url) => {
      const worker = new Worker(url)

      worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
        if (armed && event.data._tag === 'Query') {
          armed = false

          event.stopImmediatePropagation()

          Deferred.doneUnsafe(busy, Effect.succeed(worker))
        }
      })

      return worker
    })

    yield* pool.sql.reserve

    const blocked = yield* start(Effect.flip(pool.sql`SELECT 1`))

    const lost = yield* Deferred.await(busy)

    const order: Array<string> = []

    const read = (name: 'Tasks' | 'Command') =>
      pool.sql`SELECT 2 AS value`.pipe(
        Effect.provideService(ReaderPriority, name),
        Effect.tap(() => Effect.sync(() => order.push(name))),
        start,
      )

    const task = yield* read('Tasks')
    const command = yield* read('Command')

    lost.terminate()

    expect((yield* Fiber.join(blocked)).reason._tag).toBe('ConnectionError')
    expect(yield* Fiber.join(command)).toEqual([{ value: 2 }])

    yield* Fiber.join(task)

    expect(order).toEqual(['Command', 'Tasks'])
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, Reactivity.layer]),
    Effect.timeout('15 seconds'),
    Effect.runPromise,
  ))
