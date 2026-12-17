import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { SqliteFileLock } from '@harness/sqlite-file-lock/sqlite-file-lock'
import { Effect, FileSystem, Result } from 'effect'

import { threadRunIsLive, trackThreadRun, withThreadLock } from './thread-runtime.ts'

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

      const acquired = yield* Effect.forEach(Array.from({ length: 256 }), () => run)
      const readerExit = yield* Effect.promise(() => reader.exited)
      const after = yield* status

      return { before, during, retained, acquired: acquired.every(Boolean), readerExit, after }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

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

      const holder = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn(
            [
              process.execPath,
              new URL('./thread-activity-crash.fixture.ts', import.meta.url).pathname,
              filename,
            ],
            { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' },
          ),
        ),
        (child) => Effect.sync(() => child.kill()),
      )

      yield* waitForReady(holder.stdout)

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

let result: Awaited<ReturnType<typeof raceStatusReads>>
let crash: Awaited<ReturnType<typeof observeCrash>>

beforeAll(async () => {
  const [raced, killed] = await Promise.all([raceStatusReads(), observeCrash()])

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
