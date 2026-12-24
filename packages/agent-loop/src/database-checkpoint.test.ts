import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { makeWalCheckpoint } from './database-checkpoint.ts'
import type { WorkerRequest, WorkerResponse } from './database-protocol.ts'

const entry = new URL('./database-worker.ts', import.meta.url).href

const writer = (filename: string) => {
  const worker = new Worker(entry)

  worker.postMessage({ _tag: 'Init', filename, readonly: false })

  let id = 0

  const send = (request: WorkerRequest) => {
    const reply = Promise.withResolvers<WorkerResponse>()

    worker.addEventListener(
      'message',
      (event: MessageEvent<WorkerResponse>) => reply.resolve(event.data),
      { once: true },
    )

    worker.postMessage(request)

    return reply.promise
  }

  const query = async (text: string) => {
    const result = await send({ _tag: 'Query', id: id++, text, params: [], safeIntegers: false })

    if (result._tag === 'Error') {
      return result.error.code
    }

    return result._tag === 'Query' ? result.value : result._tag
  }

  const append = async (recordedAt: number) => {
    const event = { _tag: 'RunEnded', runId: RunId.make('run') } as const
    const group = [{ threadId: ThreadId.make('thread'), recordedAt, events: [event] }]

    const result = await send({ _tag: 'Append', id: id++, group })

    if (result._tag === 'Error') {
      return result.error.code
    }

    return result._tag === 'Append' ? result.value[0]?._tag : result._tag
  }

  return {
    append,
    query,
    close: () => send({ _tag: 'Close', id: id++ }),
    [Symbol.dispose]: () => worker.terminate(),
  }
}

const setup = (db: Database) => {
  db.run('PRAGMA page_size=512; PRAGMA journal_mode=WAL; CREATE TABLE sample(n)')
}

const checkpointAtClose = async (filename: string) => {
  using db = new Database(filename)

  setup(db)

  using connection = writer(filename)

  const backstop = await connection.query('PRAGMA wal_autocheckpoint')

  const write = await connection.query('INSERT INTO sample VALUES (zeroblob(300000))')

  const closed = await connection.close()

  return {
    backstop,
    write,
    closed: closed._tag,
    copied: Bun.file(filename).size >= 300_000,
  }
}

const pressure = async (filename: string) => {
  using db = new Database(filename)

  setup(db)

  db.run('CREATE TABLE thread_events (thread_id, sequence, payload, recorded_at, output_zstd)')

  using connection = writer(filename)

  const retention = await connection.query('PRAGMA journal_size_limit')

  await connection.query('INSERT INTO sample VALUES (zeroblob(700000))')

  const postponed = Bun.file(filename).size < 700_000

  db.run('BEGIN; SELECT count(*) FROM sample')

  const initial = await connection.query('INSERT INTO sample VALUES (zeroblob(9000000))')

  const malformed = await connection.append(-1)

  const append = await connection.append(1)

  const query = await connection.query('INSERT INTO sample VALUES (1)')

  const pinned = db.query('SELECT count(*) FROM sample').values()

  db.run('COMMIT')

  const resumed = await connection.append(2)

  await connection.query('INSERT INTO sample VALUES (2)')

  const records = db
    .query('SELECT sequence, recorded_at FROM thread_events ORDER BY sequence')
    .values()

  const saved = db.query("SELECT n FROM sample WHERE typeof(n) = 'integer' ORDER BY n").values()
  const bounded = Bun.file(filename + '-wal').size <= 8 * 1024 * 1024

  const timeout = await connection.query('PRAGMA busy_timeout')

  await connection.close()

  return {
    retention,
    postponed,
    initial,
    malformed,
    append,
    query,
    pinned,
    resumed,
    records,
    saved,
    bounded,
    timeout,
  }
}

const idleWriter = (filename: string) => {
  using db = new Database(filename)

  setup(db)

  using reader = new Database(filename, { readonly: true })

  db.run('PRAGMA wal_checkpoint(TRUNCATE)')

  db.run('INSERT INTO sample VALUES (zeroblob(100000))')

  reader.run('BEGIN; SELECT count(*) FROM sample')

  db.run('INSERT INTO sample VALUES (zeroblob(200000))')

  const work = new Set<() => void>()

  const checkpoint = makeWalCheckpoint(db, (task) => {
    work.add(task)

    return () => {
      work.delete(task)
    }
  })

  if (!checkpoint) {
    throw new Error('Writer missing its WAL policy')
  }

  const idle = () => {
    for (const run of work) {
      work.delete(run)

      run()
    }

    return Bun.file(filename).size
  }

  const events = [{ _tag: 'RunEnded', runId: RunId.make('r') }] as const

  const end = {
    _tag: 'Append',
    id: 1,
    group: [{ threadId: ThreadId.make('t'), recordedAt: 1, events }],
  } as const

  const reply = {
    _tag: 'Append',
    id: 1,
    value: [{ _tag: 'Committed', receipts: [{ sequence: 1, recordedAt: 1 }] }],
  } as const

  checkpoint.observe(end, { ...reply, value: [{ _tag: 'Committed', receipts: [] }] })

  const declined = idle()

  checkpoint.observe(end, reply)

  const other = { _tag: 'Query', id: 2, text: 'SELECT 1', params: [], safeIntegers: false } as const

  checkpoint.before(other)

  const active = idle()

  checkpoint.observe(other, { _tag: 'Query', id: 2, value: [] })

  const partial = idle()
  const pinned = reader.query('SELECT count(*) FROM sample').values()

  reader.run('COMMIT')

  checkpoint.before(end)

  checkpoint.observe(end, reply)

  const complete = idle()

  return { declined, active, partial, complete, pinned }
}

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()

  return yield* Effect.promise(async () => ({
    close: await checkpointAtClose(join(directory, 'close.sqlite')),
    idle: idleWriter(join(directory, 'idle.sqlite')),
    pressure: await pressure(join(directory, 'pressure.sqlite')),
  }))
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
}, 35_000)

test('the writer raises the automatic checkpoint threshold and leaves a small log alone at close', () => {
  expect(observed.close).toEqual({
    backstop: [{ wal_autocheckpoint: 8192 }],
    write: [],
    closed: 'Closed',
    copied: false,
  })
})

test('on a small log a committed run end schedules passive work at writer idle and a pinned reader keeps its snapshot', () => {
  expect(observed.idle.declined).toBeLessThan(100_000)
  expect(observed.idle.active).toBeLessThan(100_000)
  expect(observed.idle.partial).toBeGreaterThanOrEqual(100_000)
  expect(observed.idle.partial).toBeLessThan(300_000)
  expect(observed.idle.pinned).toEqual([[1]])
  expect(observed.idle.complete).toBeGreaterThanOrEqual(300_000)
})

test('WAL pressure preserves writes and reuses the log after a pinned reader leaves', () => {
  expect(observed.pressure).toEqual({
    retention: [{ journal_size_limit: 8_388_608 }],
    postponed: true,
    initial: [],
    malformed: 'Rejected',
    append: 'Committed',
    query: [],
    pinned: [[1]],
    resumed: 'Committed',
    records: [
      [1, 1],
      [2, 2],
    ],
    saved: [[1], [2]],
    bounded: true,
    timeout: [{ timeout: 5000 }],
  })
})

test('a private memory database does not schedule WAL maintenance', () => {
  using db = new Database(':memory:')

  expect(makeWalCheckpoint(db)).toBeUndefined()
})
