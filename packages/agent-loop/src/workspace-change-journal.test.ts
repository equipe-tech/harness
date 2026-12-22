import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { BunFileSystem } from '@effect/platform-bun'
import { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect, FileSystem } from 'effect'

import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'
import { ThreadStore } from './thread-store.ts'
import { open, seedCatalog, withJournal } from './workspace-change-journal.fixture.ts'
import type { ReadChanges } from './workspace-change-journal.fixture.ts'
import { installWorkspaceJournal } from './workspace-change-journal.ts'

const baseline = Effect.fnUntraced(function* (read: ReadChanges) {
  const result = yield* read()

  if (!result) {
    return yield* Effect.die('Missing workspace cursor')
  }

  expect(result.changes).toBeNull()

  return result.cursor
})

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
        INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('three', 1, '{"_tag":"InputQueued","text":"private prompt"}', 1);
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

test('batched trimming bounds the journal without extending the replay limit', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      const cursor = yield* baseline(read)

      const bounds = db.query(
        'SELECT min(sequence), max(sequence), count(*) FROM workspace_changes',
      )

      db.exec(`
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 4351)
        INSERT INTO threads SELECT 'id-' || n, NULL FROM ids;
      `)

      expect(bounds.values()).toEqual([[1, 4351, 4351]])

      expect(yield* read({ ...cursor, sequence: 254 })).toEqual({
        cursor: { ...cursor, sequence: 4351 },
        changes: null,
      })

      db.exec("INSERT INTO threads VALUES ('id-4352', NULL)")

      expect(bounds.values()).toEqual([[257, 4352, 4096]])

      const current = { ...cursor, sequence: 4352 }

      expect(yield* read({ ...cursor, sequence: 255 })).toEqual({ cursor: current, changes: null })

      const retained = yield* read({ ...cursor, sequence: 256 })

      expect(retained?.changes?.length).toBe(4096)
      expect(retained?.changes?.[0]).toEqual({ kind: 'Thread', id: 'id-257' })
      expect(retained?.changes?.at(-1)).toEqual({ kind: 'Thread', id: 'id-4352' })
      expect(yield* read(current)).toEqual({ cursor: current, changes: [] })
    }),
  ))

test.each([
  ['deleted', 'DELETE FROM workspace_changes WHERE sequence = 2'],
  ['moved', 'UPDATE workspace_changes SET sequence = -1 WHERE sequence = 2'],
  ['moved by rowid', 'UPDATE workspace_changes SET rowid = -1 WHERE rowid = 2'],
])('a %s journal tail cannot hide a change that reuses its sequence', (_name, change) =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      db.exec("INSERT INTO threads VALUES ('one', NULL), ('two', NULL)")

      const before = yield* baseline(read)

      db.exec(`${change}; UPDATE threads SET title = 'changed' WHERE id = 'one'`)

      const next = yield* baseline(read)

      expect([before.sequence, next.sequence]).toEqual([2, 2])
      expect(next.epoch).not.toBe(before.epoch)
      expect(yield* read(before)).toEqual({ cursor: next, changes: null })
    }),
  ),
)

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

      db.exec('UPDATE workspace_changes SET sequence = 9007199254740992 WHERE sequence = 3')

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
        INSERT INTO workspace_changes VALUES (9007199254740990, 'Thread', 'first');
      `)

      const before = yield* baseline(read)

      db.exec("UPDATE threads SET id = 'second'")

      const next = yield* baseline(read)

      expect(next.epoch).not.toBe(before.epoch)
      expect(yield* read(before)).toEqual({ cursor: next, changes: null })

      db.exec("UPDATE threads SET title = 'changed'")

      expect(yield* read(next)).toEqual({
        cursor: { ...next, sequence: next.sequence + 1 },
        changes: [{ kind: 'Thread', id: 'second' }],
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
          INSERT INTO thread_events (thread_id, sequence, payload, recorded_at) VALUES ('lost', 1, '{"_tag":"InputQueued"}', 17);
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

test('event opens on the same workers keep valid cursors and repair missing or altered coverage', () =>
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

      for (const change of [
        "UPDATE workspace_change_cursor SET sources = 'threads'",
        'DROP TABLE workspace_changes',
        'DROP TABLE workspace_change_cursor',
      ]) {
        const prior = yield* baseline(database.workspaceChanges)

        yield* reopen

        expect(yield* baseline(database.workspaceChanges)).toEqual(prior)

        external.exec(change)

        yield* reopen

        expect((yield* baseline(database.workspaceChanges)).epoch).not.toBe(prior.epoch)
      }

      external.exec('DROP INDEX thread_events_input_receipt')

      yield* installWorkspaceJournal(database.writer.sql)

      yield* reopen

      expect(
        external
          .query("SELECT name FROM sqlite_schema WHERE name = 'thread_events_input_receipt'")
          .values(),
      ).toEqual([['thread_events_input_receipt']])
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

test('upgrading a working journal from the previous release replaces its triggers and requires a snapshot', () =>
  Effect.gen(function* () {
    const filename = yield* seedCatalog
    const epoch = 'a'.repeat(32)

    yield* open(filename, (_read, db) =>
      Effect.sync(() => {
        const installed = db
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'workspace_change_*'",
          )
          .all()

        for (const { name } of installed) {
          db.exec(`DROP TRIGGER ${name}`)
        }

        db.exec(`
          DROP TABLE workspace_change_cursor;
          CREATE TABLE workspace_change_cursor (
            singleton INTEGER PRIMARY KEY, sources TEXT, epoch TEXT, sequence INTEGER, schema_cookie INTEGER
          );
          INSERT INTO workspace_change_cursor VALUES (1, '', '${epoch}', 0, 0);
          CREATE TRIGGER workspace_change_trim AFTER UPDATE OF sequence ON workspace_change_cursor
            WHEN NEW.sequence > 4096
            BEGIN DELETE FROM workspace_changes WHERE sequence <= NEW.sequence - 4096; END;
          CREATE TRIGGER workspace_change_rotate AFTER UPDATE OF sequence ON workspace_change_cursor
            WHEN NEW.sequence >= 9007199254740990 AND NEW.sequence - OLD.sequence BETWEEN 1 AND 2
            BEGIN
              DELETE FROM workspace_changes;
              UPDATE workspace_change_cursor SET sequence = NEW.sequence - OLD.sequence;
            END;
          CREATE TRIGGER workspace_change_threads_insert AFTER INSERT ON threads
            BEGIN
              UPDATE workspace_change_cursor SET sequence = sequence + 1;
              INSERT INTO workspace_changes SELECT sequence, 'Thread', NEW.id FROM workspace_change_cursor;
            END;
          CREATE TRIGGER projection_threads_insert AFTER INSERT ON threads
            BEGIN UPDATE thread_projection_revisions SET workspace = workspace + 1; END;
          INSERT INTO threads VALUES ('before', NULL);
        `)

        expect(db.query('SELECT sequence, id FROM workspace_changes').values()).toEqual([
          [1, 'before'],
        ])

        expect(db.query('SELECT sequence FROM workspace_change_cursor').values()).toEqual([[1]])
      }),
    )

    yield* open(filename, (read, db) =>
      Effect.gen(function* () {
        const cursor = yield* baseline(read)

        expect(yield* read({ epoch, sequence: 1 })).toEqual({ cursor, changes: null })

        db.exec("INSERT INTO threads VALUES ('after', NULL)")

        expect(yield* read(cursor)).toEqual({
          cursor: { ...cursor, sequence: 1 },
          changes: [{ kind: 'Thread', id: 'after' }],
        })

        expect(db.query('SELECT id FROM threads ORDER BY id').values()).toEqual([
          ['after'],
          ['before'],
        ])

        expect(db.query('SELECT workspace FROM thread_projection_revisions').values()).toEqual([
          [1],
        ])
      }),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('an ordinary append writes three pages after the journal reaches its limit', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const filename = yield* seedCatalog
    const id = ThreadId.make('0b3f7c1e-5a2d-4e8f-9c61-7d2a4b6e8f10')

    yield* Effect.gen(function* () {
      const store = yield* ThreadStore
      using external = new Database(filename)

      const append = store.appendBatch(id, [
        { _tag: 'ProviderAccountChanged', runId: RunId.make('run') },
      ])

      yield* append

      external.exec(`
        WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 4100)
        INSERT INTO threads SELECT 'id-' || n, NULL FROM ids;
        PRAGMA wal_checkpoint(TRUNCATE);
      `)

      yield* Effect.replicateEffect(append, 4)

      const wal = yield* fs.readFile(`${filename}-wal`)

      expect((wal.length - 32) / 4120).toBe(12)
    }).pipe(
      Effect.provide(ThreadStore.sqlite(filename)),
      Effect.provide(threadDatabaseWorkers(filename)),
    )
  }).pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))
