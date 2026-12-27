import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import { ThreadSequence } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Clock, Effect, Exit, Fiber, FileSystem, Layer, Queue, Scope } from 'effect'
import { TestClock } from 'effect/testing'

import type { WorkerResponse } from './database-protocol.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

const ended = { _tag: 'RunEnded', runId: RunId.make('one') } as const
const stop = { _tag: 'RunCancelled', runId: RunId.make('two') } as const

const invalid = {
  _tag: 'ResponseEnded',
  runId: ended.runId,
  responseId: ResponseId.make('resp-1'),
  model: 'gpt-6.2-sol',
  usage: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 0,
} as const

const start = Effect.forkChild({ startImmediately: true })

const holdReply = (
  worker: Worker,
  event: MessageEvent<WorkerResponse>,
  deliveries: Queue.Queue<() => void>,
) => {
  event.stopImmediatePropagation()

  Queue.offerUnsafe(deliveries, () => {
    worker.dispatchEvent(new MessageEvent('message', { data: event.data }))
  })
}

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const replies: Array<number> = []
  let loseNext = false
  let postpone = false
  const deliveries = yield* Queue.unbounded<() => void>()

  const workers = threadDatabaseWorkers(filename, (url, readonly) => {
    const worker = new Worker(url)

    if (!readonly) {
      worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
        if (event.data._tag !== 'Append') {
          return
        }

        if (postpone) {
          postpone = false

          holdReply(worker, event, deliveries)

          return
        }

        replies.push(event.data.value.length)

        if (loseNext) {
          loseNext = false

          event.stopImmediatePropagation()

          worker.terminate()
        }
      })
    }

    return worker
  })

  return yield* Effect.gen(function* () {
    const store = yield* ThreadStore
    const server = yield* serverDatabase(filename)

    if (!server) {
      return yield* Effect.die('Missing database')
    }

    using other = new Database(filename)
    const notifications: Array<unknown> = []

    const rows = () =>
      other
        .query('SELECT thread_id, sequence FROM thread_events ORDER BY thread_id, sequence')
        .values()

    const queue = (name: string, events: ReadonlyArray<ThreadEventData> = [ended]) =>
      start(
        store.appendBatch(ThreadId.make(name), events).pipe(
          Effect.match({
            onSuccess: (saved) => saved.map((event) => event.sequence),
            onFailure: (error) => error.operation,
          }),
        ),
      )

    const queued = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.scoped(Effect.andThen(server.writer.sql.reserve, effect))

    const batch = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* server.subscribeHistory(undefined, () => notifications.push(rows()))

        other.run(`CREATE TRIGGER reject_member BEFORE INSERT ON thread_events
        WHEN NEW.thread_id = 'reject' AND NEW.sequence = 2
        BEGIN SELECT RAISE(ABORT, 'reject second event'); END`)

        const pending = yield* queued(
          Effect.gen(function* () {
            const first = yield* queue('interrupted')
            const left = yield* queue('left', [ended, stop])
            const reject = yield* queue('reject', [ended, stop])
            const malformed = yield* queue('malformed', [ended, invalid])
            const right = yield* queue('right')
            const last = yield* queue('cancelled')

            yield* Fiber.interrupt(first)

            yield* Fiber.interrupt(last)

            return [left, reject, malformed, right]
          }),
        )

        const results = yield* Fiber.joinAll(pending)

        return { results, replies: replies.length, notifications, rows: rows() }
      }),
    )

    const lost = yield* Effect.gen(function* () {
      const pending = yield* queued(
        Effect.gen(function* () {
          loseNext = true

          return [yield* queue('uncertain-a'), yield* queue('uncertain-b')]
        }),
      )

      const results = yield* Fiber.joinAll(pending)
      const next = yield* store.append(ThreadId.make('uncertain-a'), stop)
      const counts = rows().filter(([name]) => String(name).startsWith('uncertain-'))

      return { results, next: next.sequence, counts }
    })

    const order = yield* Effect.gen(function* () {
      const startCount = replies.length

      const { pending, read } = yield* queued(
        Effect.gen(function* () {
          const one = yield* queue('ordered')

          const read = yield* start(
            server.writer.sql<{
              readonly n: number
            }>`SELECT COUNT(*) AS n FROM thread_events WHERE thread_id LIKE 'ordered%'`,
          )

          const two = yield* queue('ordered-b')
          const three = yield* queue('ordered-b', [stop])

          return { pending: [one, two, three], read }
        }),
      )

      const results = yield* Fiber.joinAll(pending)

      return { results, during: yield* Fiber.join(read), messages: replies.length - startCount }
    })

    const delayed = yield* Effect.gen(function* () {
      const [left, right] = yield* queued(
        Effect.gen(function* () {
          postpone = true

          return [yield* queue('late-a'), yield* queue('late-b')] as const
        }),
      )

      const deliver = yield* Queue.take(deliveries)

      const interrupted = yield* start(Fiber.interrupt(left))

      yield* Effect.yieldNow

      const waiting = interrupted.pollUnsafe() === undefined

      deliver()

      yield* Fiber.join(interrupted)

      return {
        waiting,
        other: yield* Fiber.join(right),
        counts: rows().filter(([name]) => String(name).startsWith('late-')),
      }
    })

    const rollback = yield* Effect.scoped(
      Effect.gen(function* () {
        other.run(`CREATE TRIGGER abort_transaction BEFORE INSERT ON thread_events
        WHEN NEW.thread_id = 'fatal-b'
        BEGIN SELECT RAISE(ROLLBACK, 'abort all'); END`)

        const hints: Array<string> = []

        yield* server.subscribeHistory(undefined, () => hints.push('commit'))

        const pending = yield* queued(
          Effect.gen(function* () {
            return [yield* queue('fatal-a'), yield* queue('fatal-b'), yield* queue('fatal-c')]
          }),
        )

        const results = yield* Fiber.joinAll(pending)
        const counts = rows().filter(([name]) => String(name).startsWith('fatal-'))

        return { results, counts, hints }
      }),
    )

    const failedCommit = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* server.writer.sql`PRAGMA foreign_keys = ON`

        other.exec(`
          CREATE TABLE parent (id INTEGER PRIMARY KEY);
          CREATE TABLE child (parent_id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
          CREATE TRIGGER invalid_parent AFTER INSERT ON thread_events
          WHEN NEW.thread_id = 'commit-b'
          BEGIN INSERT INTO child VALUES (1); END;
        `)

        const hints: Array<string> = []

        yield* server.subscribeHistory(undefined, () => hints.push('commit'))

        const pending = yield* queued(
          Effect.gen(function* () {
            return [yield* queue('commit-a'), yield* queue('commit-b')]
          }),
        )

        const results = yield* Fiber.joinAll(pending)
        const counts = rows().filter(([name]) => String(name).startsWith('commit-'))

        return { results, counts, hints }
      }),
    )

    const next = yield* store.append(ThreadId.make('commit-a'), stop)

    const submit = (id: string, clock: Clock.Clock) =>
      store.append(ThreadId.make(id), ended).pipe(Effect.provideService(Clock.Clock, clock), start)

    const timestamps = yield* Effect.gen(function* () {
      const first = yield* TestClock.make()
      const second = yield* TestClock.make()
      const before = replies.length

      const pending = yield* queued(
        Effect.gen(function* () {
          const left = yield* submit('clock-a', first)
          const right = yield* submit('clock-b', second)

          yield* first.setTime(123)

          yield* second.setTime(456)

          return [left, right]
        }),
      )

      const receipts = yield* Fiber.joinAll(pending)

      const stored = other
        .query(
          "SELECT thread_id, recorded_at FROM thread_events WHERE thread_id LIKE 'clock-%' ORDER BY thread_id",
        )
        .values()

      return {
        sizes: replies.slice(before),
        times: receipts.map(({ recordedAt }) => recordedAt),
        stored,
      }
    })

    const bounded = yield* Effect.gen(function* () {
      const before = replies.length

      const pending = yield* queued(
        Effect.gen(function* () {
          const abandoned = yield* queue('abandoned')

          yield* Fiber.interrupt(abandoned)

          return yield* Effect.forEach(
            Array.from({ length: 17 }, (_, i) => 'burst-' + i),
            (name) => queue(name),
          )
        }),
      )

      const saved = yield* Fiber.joinAll(pending)
      const abandoned = yield* store.read(ThreadId.make('abandoned'))

      return { sequences: saved.flat(), sizes: replies.slice(before), abandoned }
    })

    return {
      batch,
      lost,
      order,
      delayed,
      rollback,
      failedCommit,
      next: next.sequence,
      timestamps,
      bounded,
    }
  }).pipe(Effect.provide(ThreadStore.sqlite(filename)), Effect.provide(workers))
})

const shutdown = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  const deliveries = yield* Queue.unbounded<() => void>()
  let hold = true

  const workers = threadDatabaseWorkers(filename, (url) => {
    const worker = new Worker(url)

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      if (event.data._tag === 'Append' && hold) {
        hold = false

        holdReply(worker, event, deliveries)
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
  const deliver = yield* Queue.take(deliveries)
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

let observed: Effect.Success<typeof scenario>
let closed: Effect.Success<typeof shutdown>

beforeAll(async () => {
  const results = await Effect.all({ observed: scenario, closed: shutdown }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  observed = results.observed

  closed = results.closed
}, 35_000)

test('closing the database confirms a saved append and drops the one still waiting', () => {
  expect(closed).toEqual({
    confirmed: Exit.succeed(ThreadSequence.make(1)),
    dropped: true,
    rows: [['saved', 1]],
  })
})

test('one commit saves only valid waiting threads and publishes their complete history', () => {
  const rows = [
    ['left', 1],
    ['left', 2],
    ['right', 1],
  ]

  expect(observed.batch).toEqual({
    results: [[1, 2], 'append', 'append', [1]],
    replies: 1,
    notifications: [rows, rows],
    rows,
  })
})

test('losing the shared reply reports uncertainty for every participant without replay', () => {
  expect(observed.lost).toEqual({
    results: ['append', 'append'],
    next: 2,
    counts: [
      ['uncertain-a', 1],
      ['uncertain-a', 2],
      ['uncertain-b', 1],
    ],
  })
})

test('a writer query and a second append to one thread each start a new group', () => {
  expect(observed.order).toEqual({ results: [[1], [1], [2]], during: [{ n: 1 }], messages: 3 })
})

test('interruption after dispatch waits for the reply without cancelling a peer', () => {
  expect(observed.delayed).toEqual({
    waiting: true,
    other: [1],
    counts: [
      ['late-a', 1],
      ['late-b', 1],
    ],
  })
})

test('a transaction-wide rollback leaves every member without events or hints', () => {
  expect(observed.rollback).toEqual({
    results: ['append', 'append', 'append'],
    counts: [],
    hints: [],
  })
})

test('a deferred constraint rejects both receipts and leaves the writer ready for sequence one', () => {
  expect(observed.failedCommit).toEqual({
    results: ['append', 'append'],
    counts: [],
    hints: [],
  })

  expect(observed.next).toBe(1)
})

test('each grouped receipt and saved event uses its own clock at dispatch', () => {
  expect(observed.timestamps).toEqual({
    sizes: [2],
    times: [123, 456],
    stored: [
      ['clock-a', 123],
      ['clock-b', 456],
    ],
  })
})

test('abandoning the last checkout frees the writer and the next burst splits at sixteen', () => {
  expect(observed.bounded).toEqual({
    sequences: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    sizes: [16, 1],
    abandoned: [],
  })
})
