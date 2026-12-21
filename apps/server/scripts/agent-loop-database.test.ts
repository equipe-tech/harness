import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunServices } from '@effect/platform-bun'
import { ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { adoptSnapshot } from './agent-loop-database.ts'

const targets = [
  { id: ThreadId.make('b'), cwd: '/new/first' },
  { id: ThreadId.make('a'), cwd: '/new/second' },
] as const

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'harness-snapshot-' })
  const snapshot = join(root, 'snapshot.sqlite')
  const database = join(root, 'threads.sqlite')

  using db = new Database(snapshot)

  db.run('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT)')

  db.run('CREATE TABLE thread_events (thread_id TEXT, sequence INTEGER, payload TEXT)')

  db.run("INSERT INTO threads VALUES ('a', '/old/a'), ('b', '/old/b')")

  db.run(`INSERT INTO thread_events VALUES
    ('a', 1, '{"_tag":"RunEnded"}'), ('b', 1, '{"_tag":"RunEnded"}')`)

  return { snapshot, database }
})

const directories = (file: string) => {
  using db = new Database(file, { readonly: true })

  return db.query('SELECT cwd FROM threads ORDER BY id').values()
}

test('resumes a group by thread id and leaves the saved directories intact', () =>
  Effect.gen(function* () {
    const { snapshot, database } = yield* fixture
    const saved = yield* adoptSnapshot(snapshot, database, targets)

    expect(saved).toEqual({ threads: 2, turns: 1, events: 1, compactions: 0 })
    expect(directories(database)).toEqual([['/new/second'], ['/new/first']])
    expect(directories(snapshot)).toEqual([['/old/a'], ['/old/b']])
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('offers the source of a single saved thread for replication', () =>
  Effect.gen(function* () {
    const { snapshot, database } = yield* fixture

    using db = new Database(snapshot)

    db.run("DELETE FROM thread_events WHERE thread_id = 'a'")

    db.run("DELETE FROM threads WHERE id = 'a'")

    const saved = yield* adoptSnapshot(snapshot, database, targets)

    expect(saved.threads).toBe(1)
    expect(directories(database)).toEqual([['/new/first']])
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('rejects a different group size or a missing thread instead of cloning over it', () =>
  Effect.gen(function* () {
    const { snapshot, database } = yield* fixture
    const tooFew = yield* Effect.flip(adoptSnapshot(snapshot, database, [targets[0]]))
    const other = { id: ThreadId.make('c'), cwd: '/new/third' }
    const missing = yield* Effect.flip(adoptSnapshot(snapshot, database, [targets[0], other]))

    expect(tooFew.message).toContain('expected 1 thread')
    expect(missing.message).toContain('no thread c')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))

test('rejects a group with a different number of finished turns at the same event count', () =>
  Effect.gen(function* () {
    const { snapshot, database } = yield* fixture

    using db = new Database(snapshot)

    db.run(`UPDATE thread_events SET payload = '{"_tag":"RunStarted"}' WHERE thread_id = 'b'`)

    const invalid = yield* Effect.flip(adoptSnapshot(snapshot, database, targets))

    expect(invalid.message).toContain('inconsistent thread histories')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise))
