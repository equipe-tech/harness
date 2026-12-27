import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { checkpoint, openStorage } from '../event-storage.ts'
import { makeMeasures } from './measures.ts'
import { observeWal } from './wal-checkpoints.ts'

const withWal = (run: (db: Database, path: string) => void) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = join(yield* fs.makeTempDirectoryScoped(), 'wal.sqlite')

    new Database(path, { create: true }).close()

    using db = openStorage(path, false)

    db.run('CREATE TABLE pages (id INTEGER PRIMARY KEY, body BLOB)')

    checkpoint(db)

    run(db, path)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const insertPages = (db: Database, pages: number) =>
  db.run('INSERT INTO pages (body) VALUES (zeroblob(?))', [pages * 4096])

test('counts the frames that SQLite writes to the WAL file', () =>
  withWal((db, path) => {
    const settle = observeWal(db, path, 'none')
    const { record } = makeMeasures()
    const written: Array<number> = []

    for (const pages of [3, 40, 1]) {
      insertPages(db, pages)

      written.push(settle?.(record) ?? 0)
    }

    const saved = (Bun.file(`${path}-wal`).size - 32) / (4096 + 24)

    expect(written.reduce((sum, frames) => sum + frames, 0)).toBe(saved)

    expect(settle?.(record)).toBe(0)
  }))

test('split moves the WAL once past the automatic limit and counts from its restart', () =>
  withWal((db, path) => {
    const settle = observeWal(db, path, 'split')
    const { record, summary } = makeMeasures()

    insertPages(db, 1100)

    expect(settle?.(record)).toBeGreaterThan(1100)

    expect(summary().checkpoint?.count).toBe(1)

    insertPages(db, 3)

    const restarted = settle?.(record)

    const report = db
      .query<{ busy: number; log: number }, []>('PRAGMA wal_checkpoint(PASSIVE)')
      .get()

    expect(report?.busy).toBe(0)

    expect(report?.log).toBeGreaterThan(1)

    expect(restarted).toBe(report?.log)

    expect(summary().checkpoint?.count).toBe(1)
  }))

test('a snapshot truncation preserves frames on both sides of the reset', () =>
  withWal((db, path) => {
    const settle = observeWal(db, path, 'split')
    const { record, summary } = makeMeasures()

    insertPages(db, 550)

    const before = settle?.(record)

    checkpoint(db)

    expect(settle?.(record)).toBe(0)

    insertPages(db, 550)

    expect(before).toBeGreaterThan(550)
    expect(settle?.(record)).toBeGreaterThan(550)
    expect(summary().checkpoint).toBeUndefined()
  }))
