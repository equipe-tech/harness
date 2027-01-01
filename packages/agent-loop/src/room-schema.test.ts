import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { join } from 'node:path'

import { BunFileSystem } from '@effect/platform-bun'
import { Effect, FileSystem } from 'effect'

import { openEventDatabase } from './event-schema.ts'
import { serverDatabase, threadDatabaseWorkers } from './thread-database.ts'

const openEvents = (filename: string) =>
  openEventDatabase(filename).pipe(Effect.provide(threadDatabaseWorkers(filename)), Effect.scoped)

const reopen = (filename: string) =>
  Effect.gen(function* () {
    const database = yield* serverDatabase(filename)

    if (!database) {
      return yield* Effect.die('Missing server database')
    }

    yield* database.writer.sql`PRAGMA query_only = ON`

    yield* openEventDatabase(filename)

    return yield* database.workspaceChanges()
  }).pipe(Effect.provide(threadDatabaseWorkers(filename)), Effect.scoped)

const membership = Effect.fnUntraced(function* (filename: string) {
  using db = new Database(filename)

  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT DEFAULT '/project', project TEXT,
      thread_group TEXT DEFAULT '{"id":"group"}', coordinator TEXT, archived_at INTEGER, lifecycle TEXT
    );
    CREATE TABLE thread_starts (id TEXT PRIMARY KEY, request TEXT);
    INSERT INTO threads (id, lifecycle) VALUES
      ('completed', '{"state":"Completed"}'), ('snoozed', '{"state":"Snoozed"}');
    INSERT INTO threads (id, project, cwd) VALUES ('paused', '/project', '/worktree');
    INSERT INTO threads (id) VALUES ('placed');
    INSERT INTO thread_starts VALUES ('placed', '{}'), ('unplaced', '{}');
    INSERT INTO threads (id, coordinator) VALUES ('worker', 'completed');
    INSERT INTO threads (id, coordinator, thread_group) VALUES ('side', 'completed', NULL), ('converted', NULL, NULL);
    INSERT INTO threads (id, archived_at) VALUES ('archived', 1);
  `)

  yield* openEvents(filename)

  db.exec(`
    INSERT INTO rooms (id, project, group_id, created_at) VALUES ('room', '/project', 'group', 1);
    INSERT INTO thread_events (thread_id, sequence, payload)
    VALUES ('paused', 1, '{"_tag":"RunPaused","runId":"run"}');
  `)

  yield* reopen(filename)

  return db
    .query("SELECT thread_id FROM room_members WHERE room = 'room' ORDER BY thread_id")
    .values()
    .flat()
})

const upgraded = Effect.fnUntraced(function* (filename: string) {
  using db = new Database(filename)

  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, cwd TEXT, project TEXT, thread_group TEXT, coordinator TEXT, archived_at INTEGER
    );
    INSERT INTO threads (id, cwd, thread_group) VALUES ('reader', '/project', '{"id":"build"}');
  `)

  yield* openEvents(filename)

  db.exec(`
    INSERT INTO rooms VALUES ('room', '/project', 'build', 1);
    INSERT INTO room_posts VALUES ('room', 1, 'post', NULL, NULL, 'hello', '[]', NULL, 1);
    INSERT INTO room_unread VALUES ('reader', 'room', 1, 0);
    DROP TABLE background_waits;
    DROP TABLE room_budgets;
    DROP TABLE room_wakes;
    DROP TABLE room_blocked;
  `)

  yield* openEvents(filename)

  db.exec(`
    INSERT INTO background_waits (thread_id, id, run_id, name, watch)
    VALUES ('reader', 1, 'run', 'Room: Build', '{"target":{"kind":"room","room":"room","until":"post"}}');
    INSERT INTO room_wakes VALUES ('reader', 1, 'room', 'author', 1, 1, 1);
    DELETE FROM background_waits;
  `)

  yield* reopen(filename)

  return db
    .query(`
    SELECT (SELECT COUNT(*) FROM room_wakes), (SELECT COUNT(*) FROM room_unread),
      (SELECT text FROM room_posts WHERE room = 'room' AND sequence = 1)
  `)
    .values()
})

const repairRead = Effect.fnUntraced(function* (filename: string) {
  using db = new Database(filename)

  db.exec(`
    INSERT INTO room_unread VALUES ('paused', 'room', 1, 0), ('paused', 'room', 2, 0);
    DROP TRIGGER room_unread_read;
  `)

  yield* Effect.scoped(openEventDatabase(filename))

  db.exec(`
    INSERT INTO thread_events (thread_id, sequence, payload)
    VALUES ('paused', 2, '{"_tag":"RoomPostsRead","room":"room","through":1}');
  `)

  return db.query("SELECT sequence FROM room_unread WHERE thread_id = 'paused'").values().flat()
})

const upgradeBudget = Effect.fnUntraced(function* (filename: string) {
  using db = new Database(filename)

  db.exec(`
    DROP TABLE room_wakes;
    CREATE TABLE room_wakes (
      thread_id TEXT NOT NULL, id INTEGER NOT NULL, room TEXT NOT NULL, author TEXT NOT NULL,
      sequence INTEGER NOT NULL, woken_at INTEGER NOT NULL, counted INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(thread_id, id)
    ) STRICT, WITHOUT ROWID;
    INSERT INTO room_wakes VALUES ('paused', 1, 'room', 'author', 1, 1, 1);
    DROP TRIGGER room_budget_input;
    CREATE TRIGGER room_budget_input AFTER INSERT ON thread_events
    WHEN json_extract(NEW.payload, '$._tag') = 'QuestionAnswered'
    BEGIN UPDATE room_wakes SET counted = 0; END;
  `)

  yield* openEvents(filename)

  db.exec(`
    INSERT INTO thread_events (thread_id, sequence, payload)
    VALUES ('paused', 3, '{"_tag":"QuestionAnswered","teamQuestionSequence":2}');
  `)

  return db.query("SELECT cause, counted FROM room_wakes WHERE thread_id = 'paused'").values()
})

const scenario = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped()
  const filename = join(directory, 'events.sqlite')

  yield* openEvents(filename)

  return {
    upgraded: yield* upgraded(join(directory, 'upgraded.sqlite')),
    withoutCatalog: yield* Effect.result(reopen(filename)),
    members: yield* membership(join(directory, 'members.sqlite')),
    unread: yield* repairRead(join(directory, 'members.sqlite')),
    budget: yield* upgradeBudget(join(directory, 'members.sqlite')),
  }
})

let observed: Effect.Success<typeof scenario>

beforeAll(async () => {
  observed = await scenario.pipe(
    Effect.scoped,
    Effect.provide(BunFileSystem.layer),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
}, 40_000)

test('rebuilding background waits restores wake cancellation without clearing room posts', () => {
  expect(observed.upgraded).toEqual([[0, 1, 'hello']])
})

test('room members include inactive coordinators and placed starts, not children or archived threads', () => {
  expect(observed.members).toEqual(['completed', 'paused', 'placed', 'snoozed'])
})

test('reopening restores a missing read trigger that clears only the covered posts', () => {
  expect(observed.unread).toEqual([2])
})

test('reopening preserves prior post charges and replaces the trigger that reset on every answer', () => {
  expect(observed.budget).toEqual([['Post', 1]])
})

test('a database without the catalog reopens with no migration', () => {
  expect(observed.withoutCatalog).toMatchObject({
    _tag: 'Success',
    success: { cursor: { sequence: 0 } },
  })
})
