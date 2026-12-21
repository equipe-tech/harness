import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import {
  canonicalDatabase,
  ReaderPriority,
  serverDatabase,
  threadDatabaseWorkers,
} from './thread-database.ts'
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

test('a warm open checks the saved cursor without inspecting the schema again', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog
    const queries: Array<string> = []

    yield* Effect.gen(function* () {
      const open = Effect.void.pipe(Effect.provide(ThreadStore.sqlite(filename)))

      yield* open

      yield* open.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          queries.push(statement.compile()[0])

          return Effect.succeed(statement)
        }),
      )
    }).pipe(Effect.provide(threadDatabaseWorkers(filename)))

    expect(queries.some((sql) => sql.includes('FROM workspace_change_cursor'))).toBe(true)
    expect(queries.some((sql) => /sqlite_schema|pragma_table_info/iu.test(sql))).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

test('cancellation gets the next reader ahead of a normal reopen after a shared repair', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const start = Effect.forkChild({ startImmediately: true })
      const release = yield* Deferred.make<void>()
      const order: Array<string> = []

      const repair = yield* start(
        database.ensureEventSchema(
          Deferred.await(release).pipe(
            Effect.andThen(installWorkspaceJournal(database.writer.sql)),
          ),
        ),
      )

      const reopen = (priority: 'Thread' | 'Cancel') =>
        database.ensureEventSchema(Effect.die('Redundant repair')).pipe(
          Effect.provideService(ReaderPriority, priority),
          Effect.tap(() => Effect.sync(() => order.push(priority))),
          start,
        )

      yield* database.reader.reserve

      const pending = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* database.reader.reserve

          const normal = yield* Effect.forEach(Array.from({ length: 79 }), () => reopen('Thread'))
          const cancel = yield* reopen('Cancel')

          yield* Deferred.succeed(release, undefined)

          yield* Fiber.join(repair)

          for (const task of [repair, ...normal, cancel]) {
            task.currentDispatcher.flush()
          }

          return [...normal, cancel]
        }),
      )

      yield* Fiber.joinAll(pending)

      expect(order).toHaveLength(80)
      expect(order[0]).toBe('Cancel')
    }).pipe(Effect.scoped, Effect.provide(threadDatabaseWorkers(filename)))
  }).pipe(Effect.scoped, Effect.provide(BunFileSystem.layer), Effect.runPromise))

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
