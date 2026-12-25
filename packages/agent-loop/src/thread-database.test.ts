import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'

import { canonicalDatabase } from './database-path.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { seedCatalog } from './workspace-change-journal.fixture.ts'
import { installWorkspaceJournal } from './workspace-change-journal.ts'

test('the database path stays stable when missing directories below a symlink are created', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped())
    const physical = join(root, 'physical')
    const target = join('alias', 'new', 'state', 'threads.sqlite')
    const database = join(root, target)
    const expected = join(physical, 'new', 'state', 'threads.sqlite')
    const link = join(root, 'linked.sqlite')

    yield* fs.makeDirectory(physical)

    yield* fs.symlink(physical, join(root, 'alias'))

    yield* fs.symlink(target, link)

    expect(yield* canonicalDatabase(database)).toBe(expected)
    expect(yield* canonicalDatabase(link)).toBe(expected)

    yield* fs.makeDirectory(dirname(database), { recursive: true })

    expect(yield* canonicalDatabase(database)).toBe(expected)

    yield* fs.writeFileString(database, '')

    expect(yield* canonicalDatabase(database)).toBe(expected)
    expect(yield* canonicalDatabase(link)).toBe(expected)
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('an intervening schema change makes a waiting reopen repair the journal again', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    yield* Effect.void.pipe(Effect.provide(ThreadStore.sqlite(filename)))

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const start = Effect.forkChild({ startImmediately: true })
      const release = yield* Deferred.make<void>()
      const install = installWorkspaceJournal(database.writer.sql)
      const first = yield* install

      const repairing = yield* start(
        database.ensureEventSchema(Deferred.await(release).pipe(Effect.as(first))),
      )

      const waiting = yield* start(database.ensureEventSchema(install))

      yield* database.writer.sql`CREATE TABLE new_source (id INTEGER PRIMARY KEY)`

      yield* Deferred.succeed(release, undefined)

      yield* Fiber.joinAll([repairing, waiting])

      yield* database.ensureEventSchema(Effect.die('Missing repaired coverage'))

      expect((yield* database.workspaceChanges())?.cursor.sequence).toBe(0)
    }).pipe(Effect.provide(threadDatabaseWorkers(filename)))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('simultaneous first opens can initialize the event store beyond one reader queue', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const pending = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* database.reader.reserve

          yield* database.reader.reserve

          return yield* Effect.forEach(Array.from({ length: 80 }), () =>
            Effect.void.pipe(
              Effect.provide(ThreadStore.sqlite(filename)),
              Effect.match({
                onFailure: (error) => error.operation,
                onSuccess: () => 'ready',
              }),
              Effect.forkChild({ startImmediately: true }),
            ),
          )
        }),
      )

      const results = yield* Fiber.joinAll(pending)

      expect(results.filter((result) => result === 'ready')).toHaveLength(80)
      expect((yield* database.workspaceChanges())?.cursor.sequence).toBe(0)
    }).pipe(Effect.provide(threadDatabaseWorkers(filename)))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
