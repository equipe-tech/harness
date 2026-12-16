import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'
import type { SqlError } from 'effect/sql/SqlError'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'

type ReadChanges = NonNullable<
  Effect.Success<ReturnType<typeof serverDatabase>>
>['workspaceChanges']

const seedCatalog = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const filename = join(yield* fs.makeTempDirectoryScoped(), 'threads.sqlite')
  using seed = new Database(filename)

  seed.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT) WITHOUT ROWID;
    CREATE TABLE thread_starts (id TEXT PRIMARY KEY, request TEXT) WITHOUT ROWID;
    CREATE TABLE projects (path TEXT PRIMARY KEY, name TEXT) WITHOUT ROWID;
    CREATE TABLE unrelated (value TEXT);
  `)

  return filename
})

const open = <A, E>(
  filename: string,
  use: (read: ReadChanges, external: Database) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const database = yield* serverDatabase(filename)

    if (!database) {
      return yield* Effect.die('Missing server database')
    }

    using external = new Database(filename)

    return yield* use(database.workspaceChanges, external)
  }).pipe(
    Effect.provide(ThreadStore.sqlite(filename)),
    Effect.provide(threadDatabaseWorkers(filename)),
  )

const baseline = Effect.fnUntraced(function* (read: ReadChanges) {
  const result = yield* read()

  if (!result) {
    return yield* Effect.die('Missing workspace cursor')
  }

  expect(result.changes).toBeNull()

  return result.cursor
})

const withJournal = (use: (read: ReadChanges, db: Database) => Effect.Effect<void, SqlError>) =>
  Effect.flatMap(seedCatalog, (filename) => open(filename, use)).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

test('external commits invalidate both sides of moves, but rollbacks and unrelated writes do not advance the cursor', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      const cursor = yield* baseline(read)

      expect(cursor.sequence).toBe(0)

      db.exec(`
        INSERT INTO unrelated VALUES ('other');
        BEGIN;
        INSERT INTO threads VALUES ('rollback', NULL);
      `)

      expect(yield* read(cursor)).toEqual({ cursor, changes: [] })

      db.exec(`
        ROLLBACK;
        BEGIN;
        INSERT INTO threads VALUES ('one', 'private title');
        INSERT INTO thread_starts VALUES ('two', 'private request');
        INSERT INTO projects VALUES ('/repo', 'private name');
        INSERT INTO thread_events VALUES ('three', 1, '{"_tag":"InputQueued","text":"private prompt"}', 1);
        COMMIT;
      `)

      const inserted = { ...cursor, sequence: 4 }

      expect(yield* read(cursor)).toEqual({
        cursor: inserted,
        changes: [
          { kind: 'Thread', id: 'one' },
          { kind: 'Thread', id: 'two' },
          { kind: 'Project', id: '/repo' },
          { kind: 'Thread', id: 'three' },
        ],
      })

      db.exec(`
        UPDATE threads SET id = 'a';
        UPDATE thread_starts SET id = 'b';
        UPDATE projects SET path = '/new';
        UPDATE thread_workspace_state SET thread_id = 'c';
      `)

      const moved = { ...cursor, sequence: 12 }

      expect(yield* read(inserted)).toEqual({
        cursor: moved,
        changes: [
          { kind: 'Thread', id: 'one' },
          { kind: 'Thread', id: 'a' },
          { kind: 'Thread', id: 'two' },
          { kind: 'Thread', id: 'b' },
          { kind: 'Project', id: '/repo' },
          { kind: 'Project', id: '/new' },
          { kind: 'Thread', id: 'three' },
          { kind: 'Thread', id: 'c' },
        ],
      })

      db.exec(
        'DELETE FROM threads; DELETE FROM thread_starts; DELETE FROM projects; DELETE FROM thread_workspace_state',
      )

      expect(yield* read(moved)).toEqual({
        cursor: { ...cursor, sequence: 16 },
        changes: [
          { kind: 'Thread', id: 'a' },
          { kind: 'Thread', id: 'b' },
          { kind: 'Project', id: '/new' },
          { kind: 'Thread', id: 'c' },
        ],
      })
    }),
  ))

test('the journal survives worker reopen and resets after interrupted or substituted coverage', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    const before = yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const cursor = yield* baseline(read)

        db.exec("INSERT INTO threads VALUES ('one', NULL); UPDATE threads SET title = 'changed'")

        return cursor
      }),
    )

    const previous = { ...before, sequence: 2 }

    yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        expect(yield* read(before)).toEqual({
          cursor: previous,
          changes: [{ kind: 'Thread', id: 'one' }],
        })

        db.exec(`
          DROP TRIGGER workspace_change_threads_update;
          UPDATE threads SET title = 'not recorded';
          CREATE TRIGGER workspace_change_threads_update AFTER UPDATE ON threads BEGIN SELECT 1; END;
        `)

        expect(yield* read(previous)).toBeNull()
      }),
    )

    yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const repaired = yield* baseline(read)

        expect(repaired.epoch).not.toBe(previous.epoch)
        expect(yield* read(previous)).toEqual({ cursor: repaired, changes: null })

        db.exec("UPDATE threads SET title = 'recorded'")

        expect(yield* read(repaired)).toEqual({
          cursor: { ...repaired, sequence: 1 },
          changes: [{ kind: 'Thread', id: 'one' }],
        })

        db.exec('DROP TRIGGER workspace_change_projects_delete')

        expect(yield* read(repaired)).toBeNull()
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('compaction keeps the entire retained interval and rejects a cursor one change too old', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      const cursor = yield* baseline(read)

      db.exec(`
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 4097)
        INSERT INTO threads SELECT 'id-' || n, NULL FROM ids;
      `)

      const current = { ...cursor, sequence: 4097 }

      expect(
        db.query('SELECT min(sequence), max(sequence), count(*) FROM workspace_changes').values(),
      ).toEqual([[2, 4097, 4096]])

      expect(yield* read(cursor)).toEqual({ cursor: current, changes: null })

      const retained = yield* read({ ...cursor, sequence: 1 })

      expect(retained?.changes?.length).toBe(4096)
      expect(retained?.changes?.[0]).toEqual({ kind: 'Thread', id: 'id-2' })
      expect(retained?.changes?.at(-1)).toEqual({ kind: 'Thread', id: 'id-4097' })
      expect(yield* read(current)).toEqual({ cursor: current, changes: [] })
    }),
  ))

test('invalid cursors, missing entries and malformed rows never give partial deltas', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      const cursor = yield* baseline(read)

      db.exec("INSERT INTO projects VALUES ('/a', NULL), ('/b', NULL), ('/c', NULL)")

      const current = { ...cursor, sequence: 3 }
      const reset = { cursor: current, changes: null }

      expect(yield* read({ ...cursor, sequence: 4 })).toEqual(reset)
      expect(yield* read({ ...cursor, sequence: 0.5 })).toEqual(reset)
      expect(yield* read({ ...cursor, epoch: '0'.repeat(32) })).toEqual(reset)

      db.exec('DELETE FROM workspace_changes WHERE sequence = 2')

      expect(yield* read(cursor)).toEqual(reset)

      db.exec("UPDATE workspace_changes SET kind = 'Other' WHERE sequence = 3")

      expect(yield* read({ ...cursor, sequence: 2 })).toEqual(reset)

      db.exec('UPDATE workspace_change_cursor SET sequence = 9007199254740992')

      expect(yield* read(current)).toBeNull()

      db.exec('DELETE FROM workspace_change_cursor')

      expect(yield* read(current)).toBeNull()
    }),
  ))

test('a two-key move at the safe integer limit starts a fresh epoch', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      db.exec(`
        INSERT INTO threads VALUES ('first', NULL);
        UPDATE workspace_change_cursor SET sequence = 9007199254740989;
      `)

      const before = yield* baseline(read)

      db.exec("UPDATE threads SET id = 'second'")

      const next = yield* baseline(read)

      expect(next.epoch).not.toBe(before.epoch)
      expect(next.sequence).toBe(2)
      expect(yield* read(before)).toEqual({ cursor: next, changes: null })

      expect(yield* read({ ...next, sequence: 0 })).toEqual({
        cursor: next,
        changes: [
          { kind: 'Thread', id: 'first' },
          { kind: 'Thread', id: 'second' },
        ],
      })
    }),
  ))

test('losing a source or the event projection makes an apparently current journal unavailable', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    const before = yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const cursor = yield* baseline(read)

        db.exec('DROP TABLE projects')

        expect(yield* read(cursor)).toBeNull()

        return cursor
      }),
    )

    yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const repaired = yield* baseline(read)

        expect(repaired.epoch).not.toBe(before.epoch)

        db.exec('DROP TRIGGER thread_workspace_state_insert_other')

        expect(yield* read(repaired)).toBeNull()
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('non-text source keys allow catalog writes but force a snapshot for the affected interval', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      const cursor = yield* baseline(read)

      db.exec(`
        INSERT INTO threads VALUES ('parent', NULL), (X'FF', NULL);
        UPDATE threads SET title = 'restored';
        UPDATE threads SET id = 'child' WHERE typeof(id) = 'blob';
      `)

      expect(db.query("SELECT count(*) AS n FROM threads WHERE title = 'restored'").get()).toEqual({
        n: 2,
      })

      const current = { ...cursor, sequence: 6 }

      expect(yield* read(cursor)).toEqual({ cursor: current, changes: null })
      expect(yield* read({ ...cursor, sequence: 4 })).toEqual({ cursor: current, changes: null })

      db.exec("UPDATE threads SET title = 'again' WHERE id = 'child'")

      expect((yield* read(current))?.changes).toEqual([{ kind: 'Thread', id: 'child' }])
    }),
  ))

test('a substituted event trigger disables replay until migration rebuilds the projection and resets the epoch', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    const previous = yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const cursor = yield* baseline(read)

        db.exec(`
          DROP TRIGGER thread_workspace_state_insert_other;
          CREATE TRIGGER thread_workspace_state_insert_other AFTER INSERT ON thread_events BEGIN SELECT 1; END;
          INSERT INTO thread_events VALUES ('lost', 1, '{"_tag":"InputQueued"}', 17);
        `)

        expect(yield* read(cursor)).toBeNull()

        return cursor
      }),
    )

    yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const repaired = yield* baseline(read)

        expect(repaired.epoch).not.toBe(previous.epoch)
        expect(yield* read(previous)).toEqual({ cursor: repaired, changes: null })

        expect(
          db
            .query("SELECT last_activity_at FROM thread_workspace_state WHERE thread_id = 'lost'")
            .get(),
        ).toEqual({ last_activity_at: 17 })
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('event opens on the same workers repair a deleted cursor without a schema change', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    yield* Effect.gen(function* () {
      const database = yield* serverDatabase(filename)

      if (!database) {
        return yield* Effect.die('Missing server database')
      }

      const reopen = Effect.void.pipe(Effect.provide(ThreadStore.sqlite(filename)))

      yield* reopen

      const previous = yield* baseline(database.workspaceChanges)
      using external = new Database(filename)

      external.exec(
        "DELETE FROM workspace_change_cursor; INSERT INTO threads VALUES ('missed', NULL)",
      )

      expect(yield* database.workspaceChanges(previous)).toBeNull()

      yield* reopen

      const repaired = yield* baseline(database.workspaceChanges)

      expect(repaired.epoch).not.toBe(previous.epoch)

      expect(yield* database.workspaceChanges(previous)).toEqual({
        cursor: repaired,
        changes: null,
      })

      external.exec("UPDATE threads SET title = 'tracked'")

      expect((yield* database.workspaceChanges(repaired))?.changes).toEqual([
        { kind: 'Thread', id: 'missed' },
      ])
    }).pipe(Effect.provide(threadDatabaseWorkers(filename)))
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('restoring identical trigger SQL cannot hide an untracked write from a prior cursor', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog

    const previous = yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const cursor = yield* baseline(read)

        const trigger = db
          .query<{ sql: string }, []>(
            "SELECT sql FROM sqlite_schema WHERE name = 'workspace_change_threads_insert'",
          )
          .get()

        if (!trigger) {
          return yield* Effect.die('Missing thread trigger')
        }

        db.exec(
          "DROP TRIGGER workspace_change_threads_insert; INSERT INTO threads VALUES ('missed', NULL)",
        )

        db.exec(trigger.sql)

        expect(yield* read(cursor)).toBeNull()

        return cursor
      }),
    )

    yield* open(filename, (read) =>
      Effect.gen(function* () {
        const current = yield* baseline(read)

        expect(current.epoch).not.toBe(previous.epoch)
        expect(yield* read(previous)).toEqual({ cursor: current, changes: null })
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
