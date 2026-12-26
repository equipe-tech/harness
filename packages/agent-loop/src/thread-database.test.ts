import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Fiber, FileSystem } from 'effect'

import { canonicalDatabase } from './database-path.ts'
import {
  residentDatabaseWorkers,
  serverDatabase,
  threadDatabaseWorkers,
} from './thread-database.ts'
import { readInputReceiptEvents, ThreadStore } from './thread-store.ts'
import { seedCatalog, withCatalog } from './workspace-change-journal.fixture.ts'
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

test('reading history on an open store does not certify a damaged journal for the next input', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const store = yield* ThreadStore
      const id = ThreadId.make('warm')

      yield* store.append(id, { _tag: 'RunEnded', runId: RunId.make('old') })

      yield* store.readForRun(id)

      yield* database.writer.sql`DELETE FROM workspace_change_cursor`

      expect((yield* store.readForRun(id))[0]).toMatchObject({ runId: 'old' })
      expect(yield* database.workspaceChanges()).toBeNull()
      expect(yield* readInputReceiptEvents(filename, id, InputId.make('new'))).toEqual([])
      expect((yield* database.workspaceChanges())?.cursor.sequence).toBe(0)
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(residentDatabaseWorkers(filename)),
    ),
  ))

test('reopening a resident store repairs history triggers, the receipt index and journal coverage', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const id = ThreadId.make('reopen')
      const sql = database.writer.sql

      const open = ThreadStore.use((store) => store.readForRun(id)).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
      )

      yield* ThreadStore.use((store) =>
        store.append(id, { _tag: 'RunEnded', runId: RunId.make('before') }),
      ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

      expect(yield* open).toMatchObject([{ runId: 'before' }])

      yield* sql`DROP TRIGGER history_revision_update`

      yield* sql`DROP INDEX thread_events_input_receipt`

      yield* sql`DELETE FROM workspace_change_cursor`

      expect(yield* database.workspaceChanges()).toBeNull()

      expect(yield* open).toMatchObject([{ runId: 'before' }])
      expect((yield* database.workspaceChanges())?.cursor.sequence).toBe(0)

      yield* sql`UPDATE thread_events SET payload = json_set(payload, '$.runId', 'after')`

      expect(yield* database.reader`SELECT revision FROM thread_history_revisions`).toEqual([
        { revision: 2 },
      ])

      expect(
        yield* database.reader`
        SELECT name FROM sqlite_schema WHERE name = 'thread_events_input_receipt'
      `,
      ).toEqual([{ name: 'thread_events_input_receipt' }])

      expect(yield* open).toMatchObject([{ runId: 'after' }])
    }).pipe(Effect.provide(residentDatabaseWorkers(filename))),
  ))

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
