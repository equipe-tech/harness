import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import { Deferred, Effect, Exit, Fiber, FileSystem, Layer, Scope } from 'effect'

import type { WorkerResponse } from './database-protocol.ts'
import { makeQueuedAppend } from './queued-database-append.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const start = Effect.forkChild({ startImmediately: true })
const ended = { _tag: 'RunEnded', runId: RunId.make('one') } as const

const shutdown = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const delivery = Deferred.makeUnsafe<() => void>()
  let hold = true

  const workers = threadDatabaseWorkers(filename, (url) => {
    const worker = new Worker(url)

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      if (event.data._tag === 'Append' && hold) {
        hold = false

        event.stopImmediatePropagation()

        Deferred.doneUnsafe(
          delivery,
          Effect.succeed(() => {
            worker.dispatchEvent(new MessageEvent('message', { data: event.data }))
          }),
        )
      }
    })

    return worker
  })

  const scope = yield* Scope.fork(yield* Effect.scope)

  const services = yield* Scope.provide(scope)(
    Layer.build(ThreadStore.sqlite(filename).pipe(Layer.provideMerge(workers))),
  )

  const append = (name: string) =>
    Effect.flatMap(ThreadStore, (store) => store.append(ThreadId.make(name), ended)).pipe(
      Effect.provideContext(services),
      Effect.map(({ sequence }) => sequence),
      Effect.exit,
      start,
    )

  const saved = yield* append('saved')

  const deliver = yield* Deferred.await(delivery)

  const waiting = yield* append('waiting')
  const closing = yield* start(Scope.close(scope, Exit.void))
  const dropped = yield* Fiber.join(waiting).pipe(Effect.ensuring(Effect.sync(deliver)))

  const confirmed = yield* Fiber.join(saved)

  yield* Fiber.join(closing)

  using other = new Database(filename)

  return {
    confirmed,
    dropped: Exit.hasInterrupts(dropped),
    rows: other.query('SELECT thread_id, sequence FROM thread_events').values(),
  }
})

test('closing the database confirms a saved append and drops the one still waiting', async () => {
  const closed = await shutdown.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  expect(closed).toEqual({
    confirmed: Exit.succeed(ThreadSequence.make(1)),
    dropped: true,
    rows: [['saved', 1]],
  })
})

test('a writer released during an earlier shutdown finalizer cannot dispatch a queued append', () =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope)
    const available = Deferred.makeUnsafe<void>()
    let writes = 0

    const writer = {
      append: () =>
        Effect.sync(() => {
          writes++

          return [
            {
              _tag: 'Committed' as const,
              receipts: [{ sequence: ThreadSequence.make(1), recordedAt: 1 }],
            },
          ]
        }),
    }

    const queue = makeQueuedAppend(Effect.as(Deferred.await(available), writer), scope, undefined)

    const waiting = yield* start(
      queue.append({ threadId: ThreadId.make('waiting'), events: [ended] }),
    )

    yield* Scope.addFinalizer(
      scope,
      Effect.andThen(Deferred.succeed(available, undefined), Fiber.await(waiting)),
    )

    yield* Scope.close(scope, Exit.void)

    expect(writes).toBe(0)

    expect(Exit.hasInterrupts(yield* Fiber.await(waiting))).toBe(true)
  }).pipe(Effect.scoped, Effect.timeout('10 seconds'), Effect.runPromise))
