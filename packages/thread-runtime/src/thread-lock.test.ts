import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { threadRunIsLive, trackThreadRun, withThreadLock } from './thread-runtime.ts'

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

      yield* Effect.promise(async () => {
        const stream = reader.stdout.getReader()

        const first = await stream.read()

        stream.releaseLock()

        if (new TextDecoder().decode(first.value) !== 'ready\n') {
          throw new Error('Status reader exited before the race')
        }
      })

      const acquired = yield* Effect.forEach(Array.from({ length: 256 }), () => run)
      const readerExit = yield* Effect.promise(() => reader.exited)
      const after = yield* status

      return { before, during, retained, acquired: acquired.every(Boolean), readerExit, after }
    }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.timeout('30 seconds')),
  )

let result: Awaited<ReturnType<typeof raceStatusReads>>

beforeAll(async () => {
  result = await raceStatusReads()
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
