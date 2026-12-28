import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, Fiber, FileSystem } from 'effect'
import { Reactivity } from 'effect/reactivity'
import { SqlClient } from 'effect/sql'

import { databasePool } from './database-pool.ts'
import type { WorkerResponse } from './database-protocol.ts'
import { batchThreadLookup } from './database-statements.ts'
import { ReaderPriority, ThreadReadPolicy } from './reader-admission.ts'

test('a direct command cannot join an input owner waiting for room in a full command queue', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using external = new Database(filename, { create: true })

    external.run('PRAGMA journal_mode = WAL')

    external.run('CREATE TABLE sample AS SELECT 1 AS n')

    const { sql } = yield* databasePool(filename, true)
    const start = Effect.forkChild({ startImmediately: true })
    const command = Effect.provideService(ReaderPriority, 'Command')

    const pending = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* sql.reserve

        yield* sql.reserve

        const waiting = yield* Effect.replicateEffect(
          start(Effect.scoped(sql.reserve).pipe(command)),
          64,
        )

        const owner = yield* sql`SELECT n FROM sample`.pipe(
          batchThreadLookup,
          Effect.provideService(ThreadReadPolicy, () => 'Command'),
          start,
        )

        const direct = yield* sql`SELECT n FROM sample`.pipe(
          batchThreadLookup,
          command,
          Effect.flip,
          start,
        )

        expect(owner.pollUnsafe()).toBeUndefined()

        expect(direct.pollUnsafe()).toMatchObject({
          _tag: 'Success',
          value: { reason: { _tag: 'LockTimeoutError' } },
        })

        return { waiting, owner }
      }),
    )

    yield* Fiber.joinAll(pending.waiting)

    expect(yield* Fiber.join(pending.owner)).toEqual([{ n: 1 }])
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, Reactivity.layer]),
    Effect.timeout('15 seconds'),
    Effect.runPromise,
  ))

test('contended lookups keep priority, cancellation and individual row or error results', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
    using external = new Database(filename, { create: true })

    external.run('PRAGMA journal_mode = WAL')

    external.run('CREATE TABLE sample (n INTEGER)')

    external.run('INSERT INTO sample VALUES (1)')

    const groups: Array<ReadonlyArray<unknown>> = []

    const reader = yield* databasePool(filename, true, (url) => {
      const worker = new Worker(url)

      worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
        const response = event.data

        if (response._tag === 'Lookups') {
          groups.push(
            response.value.map((row) => (row._tag === 'Rows' ? row.value : row.error.operation)),
          )
        }
      })

      return worker
    })

    const sql = reader.sql

    const read = (value: number) =>
      sql`SELECT n + ${value} AS n FROM sample`.pipe(batchThreadLookup)

    const start = Effect.forkChild({ startImmediately: true })

    yield* sql.reserve

    const pending = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* sql.reserve

        const first = yield* start(read(10))
        const bad = yield* start(sql`SELECT n FROM missing`.pipe(batchThreadLookup, Effect.flip))
        const withdrawn = yield* start(read(11))
        const big = yield* start(read(12).pipe(Effect.provideService(SqlClient.SafeIntegers, true)))
        const small = yield* start(read(13))

        const running = yield* start(
          read(20).pipe(Effect.provideService(ThreadReadPolicy, () => 'Wait')),
        )

        const completion = (value: number, reserveLastUntil: bigint) =>
          start(read(value).pipe(Effect.provideService(ReaderPriority, { reserveLastUntil })))

        const firstEnd = yield* completion(50, 1n)
        const nextEnd = yield* completion(60, 2n)

        const command = yield* start(
          read(30).pipe(Effect.provideService(ReaderPriority, 'Command')),
        )

        const cancel = yield* start(read(40).pipe(Effect.provideService(ReaderPriority, 'Cancel')))

        yield* Fiber.interrupt(withdrawn)

        external.run('UPDATE sample SET n = 2')

        return { first, bad, big, small, running, command, cancel, firstEnd, nextEnd }
      }),
    )

    expect((yield* Fiber.join(pending.bad)).reason.operation).toBe('execute')

    expect(
      yield* Fiber.joinAll([
        pending.first,
        pending.big,
        pending.small,
        pending.running,
        pending.command,
        pending.cancel,
      ]),
    ).toEqual([[{ n: 12 }], [{ n: 14n }], [{ n: 15 }], [{ n: 22 }], [{ n: 32 }], [{ n: 42 }]])

    expect(yield* Fiber.joinAll([pending.firstEnd, pending.nextEnd])).toEqual([
      [{ n: 52 }],
      [{ n: 62 }],
    ])

    expect(groups).toEqual([
      [[{ n: 42 }]],
      [[{ n: 32 }]],
      [[{ n: 12 }], 'execute', [{ n: 14n }], [{ n: 15 }]],
      [[{ n: 22 }]],
      [[{ n: 52 }]],
      [[{ n: 62 }]],
    ])

    const pinned = yield* sql.withTransaction(
      Effect.gen(function* () {
        const before = yield* read(0)

        external.run('UPDATE sample SET n = 3')

        return [before, yield* read(0)]
      }),
    )

    expect(pinned).toEqual([[{ n: 2 }], [{ n: 2 }]])
    expect(yield* read(0)).toEqual([{ n: 3 }])
  }).pipe(
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, Reactivity.layer]),
    Effect.timeout('15 seconds'),
    Effect.runPromise,
  ))
