import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Deferred, Effect, Fiber, FileSystem, Result } from 'effect'

import {
  makeThreadLocks,
  threadRunIsLive,
  trackThreadRun,
  withThreadLock,
} from './thread-runtime.ts'

const waitForReady = (stdout: ReadableStream<Uint8Array>) =>
  Effect.promise(async () => {
    const stream = stdout.getReader()

    const first = await stream.read()

    stream.releaseLock()

    if (new TextDecoder().decode(first.value) !== 'ready\n') {
      throw new Error('Child exited before it was ready')
    }
  })

const raceStatusReads = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-activity-' })
      const filename = join(directory, 'threads.sqlite')
      const id = ThreadId.make('contended-thread')
      const status = threadRunIsLive(filename, id)
      const run = withThreadLock(filename, id, trackThreadRun(filename, id, status))
      const locks = yield* makeThreadLocks(filename)
      const reused = locks.withThreadLock(id, locks.trackThreadRun(id, status))
      const before = yield* status
      const during = yield* run
      const retained = yield* withThreadLock(filename, id, status)

      const reader = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn(
            [
              process.execPath,
              new URL('./thread-lock-reader.fixture.ts', import.meta.url).pathname,
              filename,
              id,
            ],
            { stdout: 'pipe', stderr: 'inherit' },
          ),
        ),
        (child) => Effect.sync(() => child.kill()),
      )

      yield* waitForReady(reader.stdout)

      const acquired = yield* Effect.forEach(Array.from({ length: 256 }), (_, index) =>
        index % 4 === 0 ? run : reused,
      )

      const readerExit = yield* Effect.promise(() => reader.exited)
      const after = yield* status

      return { before, during, retained, acquired: acquired.every(Boolean), readerExit, after }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

const startHolder = (fixture: string, filename: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, new URL(fixture, import.meta.url).pathname, filename], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'inherit',
      }),
    ),
    (child) => Effect.sync(() => child.kill()),
  ).pipe(Effect.tap((child) => waitForReady(child.stdout)))

const observeCrash = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-activity-crash-' })
      const filename = join(directory, 'thread.active')
      const status = SqliteFileLock.isActive(filename)

      {
        using database = new Database(filename)

        database.exec(
          'CREATE TABLE saved (value BLOB); INSERT INTO saved VALUES (randomblob(65536));',
        )
      }

      const holder = yield* startHolder('./thread-activity-crash.fixture.ts', filename)

      const live = yield* status

      yield* Effect.promise(() => {
        holder.kill('SIGKILL')

        return holder.exited
      })

      const journalLeft = yield* fs.exists(`${filename}-journal`)
      const after = yield* Effect.result(status)

      return { live, journalLeft, after }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

const observeOwners = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-owners-' })
      const filename = join(directory, 'threads.sqlite')
      const held = [ThreadId.make('first'), ThreadId.make('second')]
      const released = ThreadId.make('released')
      const probe = (id: ThreadId) => withThreadLock(filename, id, threadRunIsLive(filename, id))

      const holder = yield* startHolder('./thread-lock-owner.fixture.ts', filename)

      const free = yield* probe(released)
      const active = yield* Effect.forEach(held, (id) => threadRunIsLive(filename, id))
      const failures = yield* Effect.forEach(held, (id) => Effect.flip(probe(id)))

      yield* Effect.promise(() => {
        holder.kill('SIGKILL')

        return holder.exited
      })

      const after = yield* Effect.forEach(held, probe)

      return { free, active, failures, after }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

let owners: Awaited<ReturnType<typeof observeOwners>>
let result: Awaited<ReturnType<typeof raceStatusReads>>
let crash: Awaited<ReturnType<typeof observeCrash>>

beforeAll(async () => {
  const [raced, killed, independent] = await Promise.all([
    raceStatusReads(),
    observeCrash(),
    observeOwners(),
  ])

  owners = independent

  result = raced

  crash = killed
})

test('status reads race runners without taking the thread lock', () => {
  expect(result).toEqual({
    before: false,
    during: true,
    retained: false,
    acquired: true,
    readerExit: 0,
    after: false,
  })
})

test('a reader sees a live activity holder and a crash leaves no disk journal', () => {
  expect(crash).toEqual({ live: true, journalLeft: false, after: Result.succeed(false) })
})

test('a second process sees independent owners until their process dies', () => {
  expect(owners).toMatchObject({
    free: false,
    active: [true, true],
    failures: [
      { threadId: 'first', reason: 'Busy' },
      { threadId: 'second', reason: 'Busy' },
    ],
    after: [false, false],
  })
})

test('a WAL ownership file falls back to a dedicated lock without changing its journal mode', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-lock-fallback-' })
      const filename = join(directory, 'threads.sqlite')
      const id = ThreadId.make('dedicated')
      const acquire = withThreadLock(filename, id, Effect.void)

      yield* acquire

      const lockDirectory = join(directory, 'thread-locks')
      const [file] = yield* fs.readDirectory(lockDirectory)

      if (!file) {
        throw new Error('Expected a thread lock file')
      }

      using observer = new Database(join(lockDirectory, file))

      observer.run('PRAGMA journal_mode = WAL')

      const locks = yield* makeThreadLocks(filename)
      const held = yield* locks.withThreadLock(id, Effect.result(acquire))

      expect(held).toMatchObject({ _tag: 'Failure', failure: { threadId: id, reason: 'Busy' } })

      yield* acquire

      expect(observer.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  ))

test('interrupting and failing a run returns only its own reservations', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-release-' })
      const filename = join(directory, 'threads.sqlite')
      const locks = yield* makeThreadLocks(filename)
      const first = ThreadId.make('survivor')
      const second = ThreadId.make('interrupted')
      const ready = yield* Deferred.make<void>()

      const run = <A, E, R>(id: ThreadId, work: Effect.Effect<A, E, R>) =>
        locks.withThreadLock(id, locks.trackThreadRun(id, work))

      yield* run(
        first,
        Effect.gen(function* () {
          const holder = yield* run(
            second,
            Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.never)),
          ).pipe(Effect.forkScoped)

          yield* Deferred.await(ready)

          expect(yield* Effect.flip(run(second, Effect.void))).toMatchObject({ reason: 'Busy' })

          yield* Fiber.interrupt(holder)

          expect(yield* threadRunIsLive(filename, second)).toBe(false)
          expect(yield* Effect.flip(run(second, Effect.fail('stopped')))).toBe('stopped')
          expect(yield* run(second, threadRunIsLive(filename, second))).toBe(true)
          expect(yield* threadRunIsLive(filename, first)).toBe(true)

          expect(yield* Effect.flip(withThreadLock(filename, first, Effect.void))).toMatchObject({
            reason: 'Busy',
          })
        }),
      )

      expect(yield* withThreadLock(filename, first, threadRunIsLive(filename, first))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  ))

test('locks keep the database they opened when its symlink moves to another directory', () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-lock-alias-' })
      const [opened, other] = [join(directory, 'opened'), join(directory, 'other')]
      const alias = join(directory, 'alias')
      const id = ThreadId.make('aliased')

      yield* fs.makeDirectory(opened)

      yield* fs.makeDirectory(other)

      yield* fs.symlink(opened, alias)

      const locks = yield* makeThreadLocks(join(alias, 'threads.sqlite'))

      yield* fs.remove(alias)

      yield* fs.symlink(other, alias)

      const refused = yield* locks.withThreadLock(
        id,
        Effect.flip(withThreadLock(join(opened, 'threads.sqlite'), id, Effect.void)),
      )

      expect(refused).toMatchObject({ threadId: id, reason: 'Busy' })
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  ))
