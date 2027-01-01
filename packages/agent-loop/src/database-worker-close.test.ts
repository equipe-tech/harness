import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, FileSystem } from 'effect'

import type { StartDatabaseWorker } from './database-pool.ts'
import type { ProjectionNotice, WorkerInbound, WorkerResponse } from './database-protocol.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const id = ThreadId.make('worker-close')

const append = (filename: string, run: string, start?: StartDatabaseWorker) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    yield* store.append(id, { _tag: 'RunEnded', runId: RunId.make(run) })

    return (yield* store.read(id)).map((event) => event.sequence)
  }).pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename, start)),
  )

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const closed: Array<string> = []

  const first = yield* append(filename, 'one', (url, readonly) => {
    const worker = new Worker(url)

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse | ProjectionNotice>) => {
      if (event.data._tag === 'Closed') {
        closed.push(readonly ? 'reader' : 'writer')
      }
    })

    return worker
  })

  const wal = `${filename}-wal`
  const retained = (yield* fs.exists(wal)) ? Number((yield* fs.stat(wal)).size) : 0

  return { first, closed, retained }
})

let result: Effect.Success<typeof scenario>

beforeAll(async () => {
  result = await scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
}, 35_000)

test('the last pool closes with the committed events checkpointed', () => {
  expect(result.first).toEqual([1])
  expect(result.closed).toEqual(['reader', 'reader', 'writer'])
  expect(result.retained).toBe(0)
})

test('pool shutdown retires an idle writer when its Close reply is lost', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    const retired = yield* Deferred.make<void>()
    let dropped = 0

    const sequences = yield* append(filename, 'lost-close', (url, readonly) => {
      const worker = new Worker(url)

      if (!readonly) {
        worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
          if (event.data._tag === 'Closed') {
            dropped++

            event.stopImmediatePropagation()
          }
        })

        worker.addEventListener('close', () => Deferred.doneUnsafe(retired, Effect.void), {
          once: true,
        })
      }

      return worker
    })

    expect(sequences).toEqual([1])
    expect(dropped).toBe(1)

    yield* Deferred.await(retired)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('a stalled close releases the SQLite write lock before the pool returns', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    let held = false
    let exited = false

    class StalledWriter extends Worker {
      override postMessage(message: WorkerInbound) {
        if (message._tag !== 'Close') {
          return super.postMessage(message)
        }

        super.postMessage({
          _tag: 'Query',
          id: -1,
          text: 'BEGIN IMMEDIATE',
          params: [],
          safeIntegers: false,
        })
      }
    }

    yield* append(filename, 'stalled-close', (url, readonly) => {
      if (readonly) {
        return new Worker(url)
      }

      const worker = new StalledWriter(url)

      worker.addEventListener('message', ({ data }: MessageEvent<WorkerResponse>) => {
        if (data._tag === 'Query' && data.id === -1) {
          held = true
        }
      })

      worker.addEventListener('close', () => {
        exited = true
      })

      return worker
    })

    expect(held).toBe(true)

    using next = new Database(filename)

    next.run('BEGIN IMMEDIATE')

    expect(next.inTransaction).toBe(true)
    expect(exited).toBe(true)

    next.run('ROLLBACK')
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
