import { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { fstatSync, readdirSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { makeFileReservations } from './file-reservations.ts'
import { makeRetainedLocks } from './retained-locks.ts'
import { free, refused, requireHold, startLockPeer } from './start-lock-peer.fixture.ts'

const directory = await mkdtemp(join(tmpdir(), 'harness-retained-'))

let peer: Awaited<ReturnType<typeof startLockPeer>>

beforeAll(async () => {
  peer = await startLockPeer()
})

afterAll(() => peer.stop(directory))

const descriptors = (paths: ReadonlyArray<string>) => {
  const files = new Set(paths.map((path) => statSync(path).ino))

  return readdirSync('/dev/fd').filter((name) => {
    try {
      return files.has(fstatSync(Number(name)).ino)
    } catch {
      return false
    }
  }).length
}

test.each(['Immediate', 'Exclusive'] as const)(
  'a retained %s file refuses another process only while it is held',
  async (mode) => {
    const locks = makeRetainedLocks(mode, 1)
    const empty = join(directory, `${mode}-empty`)
    const existing = join(directory, `${mode}-existing`)

    {
      using db = new Database(existing)

      db.run('CREATE TABLE data(value)')
    }

    try {
      for (const filename of [empty, existing]) {
        for (const _ of [1, 2, 3]) {
          const release = requireHold(locks.reserve, filename)

          expect(await peer.inspect(filename)).toEqual(refused[mode])

          expect(await Bun.file(`${filename}-journal`).exists()).toBe(false)

          release()

          expect(descriptors([filename])).toBe(1)

          expect(await peer.inspect(filename)).toEqual(free)
        }
      }
    } finally {
      locks.close()
    }
  },
)

test.each([
  ['deleted', (filename: string) => rm(filename)],
  [
    'replaced',
    async (filename: string) => {
      await rename(filename, `${filename}-old`)

      await Bun.write(filename, '')
    },
  ],
  [
    'removed with its directory',
    async (filename: string) => {
      await rm(dirname(filename), { recursive: true })

      await mkdir(dirname(filename))
    },
  ],
] as const)('an idle file that was %s is opened again at its path', async (_, change) => {
  const parent = await mkdtemp(join(directory, 'changed-'))

  const filename = join(parent, 'thread.lock')
  const locks = makeRetainedLocks('Immediate', 1)

  try {
    requireHold(locks.reserve, filename)()

    await change(filename)

    const release = requireHold(locks.reserve, filename)

    expect(await peer.inspect(filename)).toEqual(refused.Immediate)

    release()

    expect(await peer.inspect(filename)).toEqual(free)
  } finally {
    locks.close()
  }
})

test('a file replaced while held is closed on release', async () => {
  const filename = join(directory, 'replaced-while-held')
  const old = `${filename}-old`
  const locks = makeRetainedLocks('Immediate', 1)

  try {
    const release = requireHold(locks.reserve, filename)

    await rename(filename, old)

    expect(descriptors([old])).toBe(1)

    release()

    expect(descriptors([old])).toBe(0)

    expect(await peer.inspect(old)).toEqual(free)
  } finally {
    locks.close()
  }
})

test('a file that stays locked after release is closed', async () => {
  const filename = join(directory, 'unverified')
  const opened: Array<Database> = []

  {
    using db = new Database(filename)

    db.run('CREATE TABLE data(value)')

    db.run('INSERT INTO data VALUES (1), (2)')
  }

  const locks = makeRetainedLocks('Immediate', 1, (path) => {
    const db = new Database(path)

    opened.push(db)

    return db
  })

  try {
    const release = requireHold(locks.reserve, filename)
    const rows = opened[0]?.query('SELECT value FROM data').iterate()

    expect(rows?.next().value).toEqual({ value: 1 })

    release()

    expect(descriptors([filename])).toBe(0)

    expect(await peer.inspect(filename)).toEqual(free)
  } finally {
    locks.close()
  }
})

test('a file switched to WAL while idle is left for a dedicated connection', () => {
  const filename = join(directory, 'idle-wal')
  const locks = makeRetainedLocks('Immediate', 1)

  try {
    requireHold(locks.reserve, filename)()

    using db = new Database(filename)

    db.run('PRAGMA journal_mode = WAL')

    expect(locks.reserve(filename)).toBeUndefined()
    expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    expect(db.query('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' })
    expect(locks.reserve(filename)).toBeFunction()
  } finally {
    locks.close()
  }
})

test('idle files stay within the limit and further owners share grouped connections', async () => {
  const locks = makeFileReservations(undefined, 2)
  const files = Array.from({ length: 8 }, (_, index) => join(directory, `bounded-${index}`))

  try {
    for (const filename of files) {
      requireHold(locks.Exclusive, filename)()
    }

    expect(descriptors(files)).toBe(2)

    const held = files.map((filename) => requireHold(locks.Exclusive, filename))

    for (const filename of files) {
      expect(await peer.inspect(filename)).toEqual(refused.Exclusive)
    }

    for (const release of held) {
      release()
    }

    expect(descriptors(files)).toBe(2)

    for (const filename of files) {
      expect(await peer.inspect(filename)).toEqual(free)
    }
  } finally {
    locks.close()
  }
})

test('closing drops idle files and keeps a held file locked until its release', async () => {
  const locks = makeFileReservations()
  const idle = join(directory, 'closed-idle')
  const busy = join(directory, 'closed-busy')

  requireHold(locks.Immediate, idle)()

  const release = requireHold(locks.Immediate, busy)

  locks.close()

  expect(descriptors([idle])).toBe(0)

  expect(await peer.inspect(busy)).toEqual(refused.Immediate)

  release()

  expect(descriptors([busy])).toBe(0)

  expect(await peer.inspect(busy)).toEqual(free)
})
