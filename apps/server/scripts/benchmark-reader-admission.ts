import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { serverDatabase, residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Console, Effect, Fiber, FileSystem } from 'effect'

const rounds = 50
const tasks = 32
const ids = Array.from({ length: 128 }, (_, index) => ThreadId.make(`thread-${index}`))
const target = ThreadId.make('thread-0')
const start = Effect.forkChild({ startImmediately: true })

const percentiles = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b)
  const at = (p: number) => sorted[Math.ceil(sorted.length * p) - 1]

  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) }
}

const benchmark = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'admission.sqlite')
  let dispatched = 0
  let queued = 0
  let sent = 0

  class Probe extends Worker {
    override postMessage(message: { readonly _tag: string }) {
      if (message._tag === 'TaskProgress') {
        dispatched++
      } else if (message._tag === 'Query') {
        sent = performance.now()

        queued = dispatched
      }

      super.postMessage(message)
    }
  }

  yield* Effect.gen(function* () {
    const db = yield* serverDatabase(filename)

    if (!db) {
      return yield* Effect.die('Missing reader pool')
    }

    const store = yield* ThreadStore

    yield* store.append(target, { _tag: 'RunEnded', runId: RunId.make('one') })

    const reader = db.reader
    const detail = reader`SELECT sequence FROM thread_events WHERE thread_id = ${target}`

    yield* reader.reserve

    yield* detail

    yield* db.taskProgress(ids)

    const round = Effect.gen(function* () {
      dispatched = 0

      sent = 0

      const { background, foreground, released } = yield* Effect.gen(function* () {
        yield* reader.reserve

        const background = yield* Effect.replicateEffect(start(db.taskProgress(ids)), tasks)
        const foreground = yield* start(detail)

        return { background, foreground, released: performance.now() }
      }).pipe(Effect.scoped)

      const rows = yield* Fiber.join(foreground)
      const finished = performance.now()
      const results = yield* Fiber.joinAll(background)

      if (
        sent < released ||
        rows[0]?.sequence !== 1 ||
        dispatched !== tasks ||
        results.some((result) => result?.length !== 1 || result[0]?.threadId !== target)
      ) {
        return yield* Effect.die('Invalid reader workload')
      }

      return {
        ahead: queued,
        waitMs: sent - released,
        roundTripMs: finished - sent,
        totalMs: performance.now() - released,
      }
    })

    const samples = yield* Effect.replicateEffect(round, rounds)

    yield* Console.log(
      JSON.stringify({
        rounds,
        tasks,
        ids: ids.length,
        tasksAhead: percentiles(samples.map((s) => s.ahead)),
        waitMs: percentiles(samples.map((s) => s.waitMs)),
        roundTripMs: percentiles(samples.map((s) => s.roundTripMs)),
        totalMs: percentiles(samples.map((s) => s.totalMs)),
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(residentDatabaseWorkers(filename, (url) => new Probe(url))),
  )
})

await benchmark.pipe(
  Effect.scoped,
  Effect.provide(BunFileSystem.layer),
  Effect.timeout('60 seconds'),
  Effect.runPromise,
)
