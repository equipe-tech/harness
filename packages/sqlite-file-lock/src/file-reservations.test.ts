import { constants, Database, SQLiteError } from 'bun:sqlite'
import { afterAll, expect, test } from 'bun:test'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { makeFileReservations } from './file-reservations.ts'

const directory = await mkdtemp(join(tmpdir(), 'harness-reservations-'))

afterAll(() => rm(directory, { force: true, recursive: true }))

const inspectable = () => {
  using db = new Database(join(directory, 'probe'))

  return db.fileControl('main', constants.SQLITE_FCNTL_LOCKSTATE, new Int32Array(2)) === 0
}

const access = (filename: string, sql: string) => {
  using db = new Database(filename)

  db.run('PRAGMA busy_timeout = 0')

  try {
    db.run(sql)

    return 'ok'
  } catch (error) {
    if (error instanceof SQLiteError) {
      return error.code
    }

    throw error
  }
}

test.each([
  ['Immediate', 'ok'],
  ['Exclusive', 'SQLITE_BUSY'],
] as const)(
  '%s excludes writers through contention, detach and slot reuse without initializing lock files',
  async (mode, reader) => {
    const reserve = makeFileReservations()[mode]
    const first = join(directory, `${mode}-first`)
    const second = join(directory, `${mode}-second`)
    const existing = join(directory, `${mode}-existing`)
    const read = 'SELECT * FROM sqlite_schema'

    {
      using db = new Database(existing)

      db.run('CREATE TABLE data(value)')

      db.run('INSERT INTO data VALUES (42)')
    }

    const release = reserve(first)

    expect(Boolean(release)).toBe(inspectable())

    if (release === undefined) {
      return
    }

    try {
      const detach = reserve(second)

      try {
        expect(detach).toBeFunction()
        expect(access(second, 'BEGIN IMMEDIATE')).toBe('SQLITE_BUSY')
      } finally {
        detach?.()
      }

      expect(access(second, 'BEGIN IMMEDIATE')).toBe('ok')

      {
        using owner = new Database(existing)

        owner.run('BEGIN IMMEDIATE')

        expect(() => reserve(existing)).toThrow(SQLiteError)
      }

      const finish = reserve(existing)

      try {
        expect(finish).toBeFunction()
        expect(access(existing, 'BEGIN IMMEDIATE')).toBe('SQLITE_BUSY')
        expect(access(first, 'BEGIN IMMEDIATE')).toBe('SQLITE_BUSY')
        expect(access(first, read)).toBe(reader)
      } finally {
        finish?.()
      }

      expect(access(first, 'BEGIN IMMEDIATE')).toBe('SQLITE_BUSY')
    } finally {
      release()
    }

    expect((await stat(first)).size).toBe(0)

    expect(access(first, 'BEGIN IMMEDIATE')).toBe('ok')

    using db = new Database(existing)

    expect(db.query('SELECT value FROM data').get()).toEqual({ value: 42 })
  },
)

test('reusing the first slot keeps the second and third files independently locked', () => {
  if (!inspectable()) {
    return
  }

  const reserve = makeFileReservations().Immediate
  const first = join(directory, 'early')
  const second = join(directory, 'held')
  const third = join(directory, 'replacement')
  const write = 'BEGIN IMMEDIATE'
  const release = reserve(first)

  expect(release).toBeFunction()

  let detach: ReturnType<typeof reserve>

  try {
    detach = reserve(second)
  } finally {
    release?.()
  }

  try {
    expect(detach).toBeFunction()
    expect(access(first, write)).toBe('ok')

    const finish = reserve(third)

    try {
      expect(finish).toBeFunction()
      expect(access(second, write)).toBe('SQLITE_BUSY')
      expect(access(third, write)).toBe('SQLITE_BUSY')
    } finally {
      finish?.()
    }

    expect(access(third, write)).toBe('ok')
    expect(access(second, write)).toBe('SQLITE_BUSY')
  } finally {
    detach?.()
  }

  expect(access(second, write)).toBe('ok')
})

test('returning slots across groups keeps every other activity lock exclusive', () => {
  if (!inspectable()) {
    return
  }

  const reserve = makeFileReservations().Exclusive

  const pairs = Array.from(
    { length: 12 },
    (_, index) => [join(directory, `done-${index}`), join(directory, `busy-${index}`)] as const,
  )

  const files = pairs.flat()
  const held = new Map<string, () => void>()
  const read = 'SELECT 1 FROM sqlite_schema'

  try {
    for (const path of files) {
      const release = reserve(path)

      if (!release) {
        throw new Error('Expected an activity reservation')
      }

      held.set(path, release)
    }

    for (const [done, busy] of pairs) {
      held.get(done)?.()

      held.delete(done)

      expect(access(done, read)).toBe('ok')
      expect(access(busy, read)).toBe('SQLITE_BUSY')
    }
  } finally {
    for (const release of held.values()) {
      release()
    }
  }

  for (const path of files) {
    expect(access(path, 'BEGIN IMMEDIATE')).toBe('ok')
  }
})

test('four locks share two connections and refill a slot after the attachment limit', () => {
  if (!inspectable()) {
    return
  }

  using probe = new Database(':memory:')
  let capacity = 0

  try {
    while (true) {
      probe.run(`ATTACH DATABASE ':memory:' AS slot${capacity}`)

      capacity++
    }
  } catch (error) {
    if (!(error instanceof SQLiteError && error.code === 'SQLITE_ERROR' && capacity >= 2)) {
      throw error
    }
  }

  let opened = 0

  const reserve = makeFileReservations(() => {
    const db = new Database(':memory:')

    opened++

    for (let i = 0; i < capacity - 2; i++) {
      db.run(`ATTACH DATABASE ':memory:' AS extra${i}`)
    }

    return db
  }).Exclusive

  const held: Array<() => void> = []

  const take = (name: string) => {
    const path = join(directory, name)
    const release = reserve(path)

    if (!release) {
      throw new Error('Expected an activity reservation')
    }

    held.push(release)

    expect(access(path, 'SELECT 1 FROM sqlite_schema')).toBe('SQLITE_BUSY')
  }

  try {
    take('one')

    take('two')

    expect(opened).toBe(1)

    take('three')

    take('four')

    expect(opened).toBe(2)

    held.shift()?.()

    take('refill')

    expect(opened).toBe(2)
  } finally {
    for (const release of held) {
      release()
    }
  }
})

test('a WAL file keeps its journal mode and is left for a dedicated connection', () => {
  const path = join(directory, 'wal')

  {
    using db = new Database(path)

    db.run('PRAGMA journal_mode = WAL')

    db.run('CREATE TABLE data(value)')
  }

  const reservations = makeFileReservations()

  expect(reservations.Immediate(path)).toBeUndefined()
  expect(reservations.Exclusive(path)).toBeUndefined()

  using db = new Database(path)

  expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
})
