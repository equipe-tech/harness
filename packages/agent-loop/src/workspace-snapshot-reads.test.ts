import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, Exit, FileSystem, Scope } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

type Storage = NonNullable<Effect.Success<ReturnType<typeof serverDatabase>>>

const withCatalog = (
  use: (storage: Storage, external: Database) => Effect.Effect<void, SqlError, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')

    {
      using seed = new Database(filename)

      seed.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, cwd TEXT, project TEXT, model TEXT, thinking TEXT, title TEXT
        ) WITHOUT ROWID;
        CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT, removed_at INTEGER) WITHOUT ROWID;
        CREATE TABLE thread_starts (
          id TEXT PRIMARY KEY, request TEXT, started_at INTEGER, failure TEXT, revision INTEGER
        ) WITHOUT ROWID;
        INSERT INTO projects VALUES ('/a', 'A', NULL), ('/b', 'B', NULL);
        INSERT INTO threads VALUES
          ('one', '/a', '/a', 'stub', 'low', 'First'),
          ('three', '/b', '/b', 'stub', 'low', 'Third'),
          ('two', '/b', '/b', 'stub', 'low', 'Second');
      `)
    }

    yield* Effect.gen(function* () {
      const storage = yield* serverDatabase(filename)

      if (!storage) {
        return yield* Effect.die('Missing server database')
      }

      using external = new Database(filename)

      yield* Effect.scoped(use(storage, external))
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

const readRows = (storage: Storage) =>
  Effect.map(storage.workspaceSnapshot(), (snapshot) => snapshot?.rows ?? [])

const list = (storage: Storage) =>
  Effect.map(readRows(storage), (rows) =>
    rows.map(({ project, projectName, id, title }) => [project, projectName, id, title].join(' ')),
  )

const renameTo = (title: string) => `UPDATE threads SET title = '${title}' WHERE id = 'one'`

test('a second reader keeps the unchanged rows that the first reader returned', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      const first = yield* Scope.make()

      yield* Scope.provide(storage.reader.reserve, first)

      const before = yield* readRows(storage)

      yield* storage.reader.reserve

      yield* Scope.close(first, Exit.void)

      external.exec(renameTo('Renamed'))

      const after = yield* readRows(storage)

      expect(after.map(({ title }) => title)).toEqual(['Renamed', 'Third', 'Second'])
      expect(after[1]).toBe(before[1])
      expect(after[2]).toBe(before[2])
    }),
  ))

test('created, moved, hidden, restored, submitted and deleted threads keep the saved list and its order', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      yield* list(storage)

      const steps: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
        [
          "INSERT INTO threads VALUES ('four', '/b', '/b', 'stub', 'low', 'Fourth')",
          ['/a A one First', '/b B four Fourth', '/b B three Third', '/b B two Second'],
        ],
        [
          "UPDATE threads SET project = '/a' WHERE id = 'two'",
          ['/a A one First', '/a A two Second', '/b B four Fourth', '/b B three Third'],
        ],
        [
          "UPDATE projects SET name = 'New' WHERE path = '/a'",
          ['/a New one First', '/a New two Second', '/b B four Fourth', '/b B three Third'],
        ],
        [
          "UPDATE projects SET removed_at = 1 WHERE path = '/a'",
          ['/b B four Fourth', '/b B three Third'],
        ],
        [
          "UPDATE projects SET removed_at = NULL WHERE path = '/a'",
          ['/a New one First', '/a New two Second', '/b B four Fourth', '/b B three Third'],
        ],
        [
          "INSERT INTO thread_starts VALUES ('four', '{}', 1, NULL, 0)",
          ['/a New one First', '/a New two Second', '/b B three Third'],
        ],
        [
          "DELETE FROM thread_starts; UPDATE threads SET title = 'Sent' WHERE id = 'four'",
          ['/a New one First', '/a New two Second', '/b B four Sent', '/b B three Third'],
        ],
        [
          "DELETE FROM threads WHERE id = 'one'; INSERT INTO threads VALUES ('zero', '/a', '/a', 'stub', 'low', 'Zero')",
          ['/a New two Second', '/a New zero Zero', '/b B four Sent', '/b B three Third'],
        ],
      ]

      for (const [change, expected] of steps) {
        external.exec(change)

        expect(yield* list(storage)).toEqual([...expected])
      }
    }),
  ))

test('a journal gap, a reset epoch, an expired base and an untracked write read every row again', () =>
  withCatalog((storage, external) =>
    Effect.gen(function* () {
      yield* list(storage)

      const newest = '(SELECT max(sequence) FROM workspace_changes)'

      const trigger = external
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_schema WHERE name = 'workspace_change_threads_update'",
        )
        .get()

      if (!trigger) {
        return yield* Effect.die('Missing thread trigger')
      }

      const touchLast = "UPDATE threads SET title = title WHERE id = 'three'"

      const changes: ReadonlyArray<readonly [string, string]> = [
        [
          'Gap',
          `${renameTo('Gap')}; ${touchLast}; DELETE FROM workspace_changes WHERE sequence = ${newest} - 1`,
        ],
        [
          'Epoch',
          `${renameTo('Epoch')}; DELETE FROM workspace_changes WHERE sequence = ${newest}; ${touchLast}`,
        ],
        [
          'Expired',
          `${renameTo('Expired')};
          WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 4400)
          INSERT INTO workspace_changes (kind, id) SELECT 'Thread', 'three' FROM ids`,
        ],
        [
          'Untracked',
          `DROP TRIGGER workspace_change_threads_update; ${renameTo('Untracked')}; ${trigger.sql}; ${touchLast}`,
        ],
        ['Uncovered', `DROP TRIGGER workspace_change_threads_update; ${renameTo('Uncovered')}`],
        [
          'Still uncovered',
          `${renameTo('Still uncovered')};
          INSERT INTO thread_starts VALUES ('later', '{}', 1, NULL, 0); DELETE FROM thread_starts`,
        ],
      ]

      for (const [title, change] of changes) {
        external.exec(change)

        expect(yield* list(storage)).toEqual([
          `/a A one ${title}`,
          '/b B three Third',
          '/b B two Second',
        ])
      }
    }),
  ))
