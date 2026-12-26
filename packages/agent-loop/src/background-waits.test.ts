import { Database, SQLiteError } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { serverDatabase } from './thread-database.ts'
import { open, withCatalog, withJournal } from './workspace-change-journal.fixture.ts'
import { installWorkspaceJournal } from './workspace-change-journal.ts'

const earlierTrigger = `CREATE TRIGGER background_waits_track AFTER INSERT ON thread_events
  WHEN CASE WHEN json_valid(NEW.payload) THEN json_extract(NEW.payload, '$._tag') IN (
    'CommandSessionOpened', 'CommandSessionClosed', 'InputQueued', 'InputAccepted',
    'InputWithdrawn', 'RunEnded', 'RunCancelled'
  ) END
  BEGIN
    INSERT OR IGNORE INTO background_waits (thread_id, id, run_id, name)
      SELECT NEW.thread_id, json_extract(NEW.payload, '$.sessionId'), json_extract(NEW.payload, '$.runId'), json_extract(NEW.payload, '$.background.name')
      WHERE json_extract(NEW.payload, '$._tag') = 'CommandSessionOpened' AND json_extract(NEW.payload, '$.background.completion') = 'resume';
    UPDATE background_waits SET input_id = json_extract(NEW.payload, '$.inputId')
      WHERE json_extract(NEW.payload, '$._tag') = 'InputQueued' AND thread_id = NEW.thread_id AND id IN (
        SELECT json_extract(value, '$.id') FROM json_each(NEW.payload, '$.background')
      );
    UPDATE background_waits SET ready = 1
      WHERE json_extract(NEW.payload, '$._tag') = 'RunEnded' AND json_type(NEW.payload, '$.failure') IS NULL
        AND thread_id = NEW.thread_id AND run_id = json_extract(NEW.payload, '$.runId') AND ready = 0;
    DELETE FROM background_waits WHERE thread_id = NEW.thread_id AND CASE json_extract(NEW.payload, '$._tag')
      WHEN 'CommandSessionClosed' THEN id = json_extract(NEW.payload, '$.sessionId') AND input_id IS NULL
        AND (json_extract(NEW.payload, '$.reason') = 'Lost' OR json_extract(NEW.payload, '$.background.status') = 'stopped')
      WHEN 'InputAccepted' THEN input_id = json_extract(NEW.payload, '$.inputId')
      WHEN 'InputWithdrawn' THEN input_id = json_extract(NEW.payload, '$.inputId')
      WHEN 'RunCancelled' THEN run_id = json_extract(NEW.payload, '$.runId') AND ready = 0
      WHEN 'RunEnded' THEN run_id = json_extract(NEW.payload, '$.runId') AND ready = 0
    END;
  END`

const installedTrigger = (db: Database) => {
  const trigger = db
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'background_waits_track'",
    )
    .get()

  if (!trigger) {
    throw new Error('Missing background wait trigger')
  }

  return trigger.sql
}

const startBuild = `
  INSERT INTO thread_events (thread_id, sequence, payload)
  VALUES ('work', 1, '{"_tag":"CommandSessionOpened","runId":"build","sessionId":7,"background":{"name":"Build","completion":"resume"}}')
`

const expectEarlierWait = (db: Database) => {
  expect(installedTrigger(db)).toBe(earlierTrigger)

  expect(db.query('SELECT id, ready, input_id FROM background_waits').values()).toEqual([
    [7, 0, null],
  ])
}

test('a failed upgrade keeps the earlier wait trigger and its pending session until retry', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const current = yield* open(filename, (_read, db) =>
        Effect.gen(function* () {
          const database = yield* serverDatabase(filename)

          if (!database) {
            return yield* Effect.die('Missing server database')
          }

          const original = installedTrigger(db)

          db.exec(`
            DROP TRIGGER background_waits_track;
            ${earlierTrigger};
            ${startBuild};
            INSERT INTO unrelated VALUES ('stop_update');
            CREATE TRIGGER stop_update BEFORE INSERT ON thread_projection_revisions
              WHEN EXISTS (SELECT 1 FROM unrelated WHERE value = 'stop_update')
              BEGIN SELECT RAISE(ABORT, 'stopped'); END;
          `)

          yield* installWorkspaceJournal(database.writer.sql)

          expectEarlierWait(db)

          return original
        }),
      )

      const attempt = yield* Effect.exit(open(filename, () => Effect.void))

      expect(attempt._tag).toBe('Failure')

      using afterFailure = new Database(filename)

      expectEarlierWait(afterFailure)

      afterFailure.run("DELETE FROM unrelated WHERE value = 'stop_update'")

      yield* open(filename, (_read, db) =>
        Effect.sync(() => {
          const waits = db.query('SELECT id, ready, input_id FROM background_waits')
          const upgraded = installedTrigger(db)

          expect(upgraded).not.toBe(earlierTrigger)
          expect(upgraded).toBe(current)
          expect(waits.values()).toEqual([[7, 0, null]])

          db.run(`
            INSERT INTO thread_events (thread_id, sequence, payload)
            VALUES ('work', 2, '{"_tag":"RunEnded","runId":"build"}')
          `)

          expect(waits.values()).toEqual([[7, 1, null]])
        }),
      )
    }),
  ))

const observeWaitBody = (db: Database) => {
  const observed = installedTrigger(db).replace(
    'BEGIN',
    'BEGIN INSERT INTO wait_body VALUES (NEW.thread_id, NEW.sequence);',
  )

  db.exec(`
    CREATE TABLE wait_body (thread_id TEXT, sequence INTEGER);
    DROP TRIGGER background_waits_track;
    ${observed};
  `)

  return db.query('SELECT thread_id, sequence FROM wait_body')
}

test('a run end skips the wait trigger body when only another thread has a wait', () =>
  withJournal((_read, db) =>
    Effect.sync(() => {
      db.run(startBuild)

      const entries = observeWaitBody(db)

      db.run(`
        INSERT INTO thread_events (thread_id, sequence, payload) VALUES
          ('other', 1, '{"_tag":"RunEnded","runId":"build"}'),
          ('work', 2, '{"_tag":"RunEnded","runId":"build"}')
      `)

      expect(entries.values()).toEqual([['work', 2]])
    }),
  ))

test('only background input enters the wait trigger body when a session is pending', () =>
  withJournal((_read, db) =>
    Effect.sync(() => {
      db.run(startBuild)

      const entries = observeWaitBody(db)

      db.run(`
        INSERT INTO thread_events (thread_id, sequence, payload) VALUES
          ('work', 2, '{"_tag":"InputQueued","inputId":"ordinary"}'),
          ('work', 3, '{"_tag":"InputQueued","inputId":"next","background":[{"id":7}]}')
      `)

      expect(entries.values()).toEqual([['work', 3]])
      expect(db.query('SELECT id, input_id FROM background_waits').values()).toEqual([[7, 'next']])
    }),
  ))

test('a malformed follow-up rejects the entire insert even before the first wait', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      const insert = db.query(`
        INSERT INTO thread_events (thread_id, sequence, payload) VALUES
          ('work', 1, '{"_tag":"InputQueued","inputId":"first"}'),
          ('work', 2, ?)
      `)

      expect(() =>
        insert.run('{"_tag":"InputQueued","inputId":"next","background":["bad"]}'),
      ).toThrow(SQLiteError)

      expect(db.query('SELECT sequence FROM thread_events').values()).toEqual([])
      expect((yield* read())?.cursor.sequence).toBe(0)

      insert.run('{"_tag":"InputQueued","inputId":"next","background":[{"id":7}]}')

      expect((yield* read())?.cursor.sequence).toBe(2)
    }),
  ))

test('a direct batch sees its new wait and journals each transition through a savepoint retry', () =>
  withJournal((read, db) =>
    Effect.gen(function* () {
      const waits = db.query('SELECT id, ready, input_id FROM background_waits')

      db.exec(`
        INSERT INTO thread_events (thread_id, sequence, payload) VALUES
          ('work', 1, '{"_tag":"RunEnded","runId":"earlier"}'),
          ('work', 2, '{"_tag":"CommandSessionOpened","runId":"build","sessionId":7,"background":{"name":"Build","completion":"resume"}}'),
          ('work', 3, '{"_tag":"RunEnded","runId":"build"}'),
          ('work', 4, '{"_tag":"InputQueued","inputId":"next","background":[{"id":7}]}');
      `)

      expect(waits.values()).toEqual([[7, 1, 'next']])

      const before = yield* read()

      if (!before) {
        return yield* Effect.die('Missing workspace cursor')
      }

      expect(before.cursor.sequence).toBe(7)

      db.exec(`
        SAVEPOINT attempt;
        INSERT INTO thread_events (thread_id, sequence, payload)
        VALUES ('work', 5, '{"_tag":"InputWithdrawn","inputId":"next"}');
      `)

      expect(waits.values()).toEqual([])

      db.exec('ROLLBACK TO attempt; RELEASE attempt')

      expect(waits.values()).toEqual([[7, 1, 'next']])
      expect((yield* read())?.cursor).toEqual(before.cursor)

      db.exec(`
        INSERT INTO thread_events (thread_id, sequence, payload)
        VALUES ('work', 5, '{"_tag":"InputAccepted","inputId":"next","runId":"later"}')
      `)

      expect(waits.values()).toEqual([])

      expect(yield* read(before.cursor)).toEqual({
        cursor: { ...before.cursor, sequence: 9 },
        changes: [{ kind: 'Thread', id: 'work' }],
      })
    }),
  ))
