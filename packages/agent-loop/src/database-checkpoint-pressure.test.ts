import { Database } from 'bun:sqlite'
import { expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { makeWalCheckpoint } from './database-checkpoint.ts'

const idleQueue = () => {
  const pending = new Set<() => void>()

  const schedule = (task: () => void) => {
    pending.add(task)

    return () => pending.delete(task)
  }

  const run = () => {
    const tasks = Array.from(pending)

    pending.clear()

    for (const task of tasks) {
      task()
    }

    return tasks.length
  }

  return { schedule, run }
}

const query = (text: string) =>
  ({ _tag: 'Query', text, params: [], safeIntegers: false, id: 1 }) as const

const saved = { _tag: 'Query', value: [], id: 1 } as const

test('WAL maintenance checkpoints a growing run without a run end, but not in a transaction', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'idle.db')
    using db = new Database(filename)

    db.run('PRAGMA journal_mode=WAL; CREATE TABLE sample(n); PRAGMA wal_checkpoint(TRUNCATE)')

    const idle = idleQueue()

    const policy = makeWalCheckpoint(db, idle.schedule)

    if (!policy) {
      throw new Error('Missing policy')
    }

    const insert = 'INSERT INTO sample VALUES(zeroblob(2228224))'

    db.run(insert)

    policy.observe(query(insert), saved)

    expect(idle.run()).toBe(0)

    db.run('BEGIN')

    db.run(insert)

    policy.observe(query(insert), saved)

    expect(idle.run()).toBe(0)

    db.run('COMMIT')

    policy.observe(query('COMMIT'), saved)

    expect(Bun.file(filename).size).toBeLessThan(40_960)
    expect(idle.run()).toBe(1)
    expect(Bun.file(filename).size).toBeGreaterThan(4_194_304)
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('WAL retries a blocked restart only after 32 MiB growth or idle, then reuses the file', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'pressure.db')
    using db = new Database(filename)

    db.run(
      'PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=777; PRAGMA journal_size_limit=8388608; CREATE TABLE sample(n)',
    )

    using reader = new Database(filename, { readonly: true })

    reader.run('BEGIN; SELECT * FROM sample')

    const idle = idleQueue()

    const policy = makeWalCheckpoint(db, idle.schedule)

    if (!policy) {
      throw new Error('Missing policy')
    }

    const requests = spyOn(db, 'query')
    const attempts = () => requests.mock.calls.filter(([text]) => text.endsWith('(RESTART)')).length

    const execute = (text: string) => {
      policy.before(query(text))

      db.run(text)

      policy.observe(query(text), saved)
    }

    execute('INSERT INTO sample VALUES(zeroblob(9000000))')

    execute('SELECT count(*) FROM sample')

    expect(attempts()).toBe(0)

    execute('BEGIN')

    expect(attempts()).toBe(1)

    execute('INSERT INTO sample VALUES(1)')

    execute('COMMIT')

    execute('SAVEPOINT outermost')

    execute('INSERT INTO sample VALUES(2)')

    execute('RELEASE outermost')

    policy.admit()

    expect(attempts()).toBe(1)
    expect(db.query('PRAGMA busy_timeout').values()).toEqual([[777]])

    execute('INSERT INTO sample VALUES(zeroblob(16000000))')

    policy.admit()

    expect(attempts()).toBe(1)

    execute('INSERT INTO sample VALUES(zeroblob(18000000))')

    policy.admit()

    policy.admit()

    expect(attempts()).toBe(2)
    expect(reader.query('SELECT count(*) FROM sample').values()).toEqual([[0]])
    expect(idle.run()).toBe(1)

    execute('SAVEPOINT outermost')

    expect(attempts()).toBe(3)

    execute('INSERT INTO sample VALUES(3)')

    execute('RELEASE outermost')

    expect(attempts()).toBe(3)

    reader.run('COMMIT')

    expect(idle.run()).toBe(1)

    execute('INSERT INTO sample VALUES(4)')

    expect(
      reader.query("SELECT n FROM sample WHERE typeof(n)='integer' ORDER BY n").values(),
    ).toEqual([[1], [2], [3], [4]])

    expect(Bun.file(filename + '-wal').size).toBeLessThanOrEqual(8_388_608)

    requests.mockRestore()
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('WAL pressure starts again at the limit after queries alone reused the log', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'queries.db')
    using db = new Database(filename)

    db.run(
      'PRAGMA page_size=512; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=777; PRAGMA journal_size_limit=8388608; CREATE TABLE sample(n)',
    )

    using reader = new Database(filename, { readonly: true })

    const policy = makeWalCheckpoint(db, () => () => undefined)

    if (!policy) {
      throw new Error('Missing policy')
    }

    const requests = spyOn(db, 'query')
    const attempts = () => requests.mock.calls.filter(([text]) => text.endsWith('(RESTART)')).length

    const execute = (text: string) => {
      policy.before(query(text))

      db.run(text)

      policy.observe(query(text), saved)
    }

    for (const expected of [1, 2]) {
      reader.run('BEGIN; SELECT * FROM sample')

      execute('INSERT INTO sample VALUES(zeroblob(9000000))')

      execute('INSERT INTO sample VALUES(1)')

      expect(attempts()).toBe(expected)

      reader.run('COMMIT')

      execute('INSERT INTO sample VALUES(2)')

      execute('INSERT INTO sample VALUES(3)')

      expect(Bun.file(filename + '-wal').size).toBeLessThanOrEqual(8_388_608)
      expect(attempts()).toBe(expected)
    }

    requests.mockRestore()
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))
