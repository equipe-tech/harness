import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { Effect, Layer } from 'effect'

import { accepted, ended, fixture, queued, run } from './thread-lifecycle.fixture.ts'
import { threadCatalogLayer } from './thread-runtime.ts'

const positions = (db: Database) =>
  Object.fromEntries(
    db
      .query<{ id: string; position: number | null }, []>('SELECT id, position FROM threads')
      .all()
      .map(({ id, position }) => [id, position]),
  )

const state = (name: string) => `lifecycle = '{"state":"${name}","revision":"r","at":1}'`

test('raises a thread only when it returns to the list and never for its activity', () =>
  run(
    Effect.gen(function* () {
      const { filename, id, store } = yield* fixture

      using db = new Database(filename)

      const raisedBy = (change: string) => {
        db.run('UPDATE threads SET position = 1 WHERE id = ?', [id])

        db.run(`UPDATE threads SET ${change} WHERE id = ?`, [id])

        return positions(db)[id] !== 1
      }

      expect(positions(db)[id]).toBeGreaterThan(1)

      db.run('UPDATE threads SET position = 1')

      yield* store.appendBatch(id, [queued, accepted, ended])

      expect(positions(db)[id]).toBe(1)

      expect(
        [
          "title = 'Renamed'",
          'read_sequence = 3',
          'pinned_at = 5',
          'pinned_at = 5',
          'pinned_at = NULL',
          'archived_at = 5',
          'archived_at = NULL',
          state('Active'),
          state('Snoozed'),
          state('Completed'),
          state('Active'),
          state('Snoozed'),
          state('Active'),
          "lifecycle = 'damaged'",
        ].map((change) => [change, raisedBy(change)]),
      ).toEqual([
        ["title = 'Renamed'", false],
        ['read_sequence = 3', false],
        ['pinned_at = 5', true],
        ['pinned_at = 5', false],
        ['pinned_at = NULL', true],
        ['archived_at = 5', false],
        ['archived_at = NULL', true],
        [state('Active'), false],
        [state('Snoozed'), false],
        [state('Completed'), false],
        [state('Active'), true],
        [state('Snoozed'), false],
        [state('Active'), true],
        ["lifecycle = 'damaged'", false],
      ])
    }),
  ))

test('places the threads of an older catalog by pin time or last activity without workers', () =>
  run(
    Effect.gen(function* () {
      const { catalog, filename, id, store } = yield* fixture
      const worker = ThreadId.make('worker')

      yield* store.appendBatch(id, [queued, accepted, ended])

      yield* catalog.prepareWorker(worker, id)

      {
        using db = new Database(filename)

        db.exec(`
          DROP TRIGGER place_new_thread;
          DROP TRIGGER raise_thread;
          ALTER TABLE threads DROP COLUMN position;
          UPDATE thread_workspace_state SET last_activity_at = 40;
          INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed, pinned_at)
          VALUES ('pinned', '/project', '', 'test', 'low', 'standard', 70);
        `)
      }

      yield* Layer.build(threadCatalogLayer(filename))

      using db = new Database(filename)

      expect(positions(db)).toEqual({ [id]: 40, pinned: 70, [worker]: null })
    }),
  ))

test('keeps the place of a new thread from its request through its slow checkout', () =>
  run(
    Effect.gen(function* () {
      const { filename } = yield* fixture

      using db = new Database(filename)

      db.exec(`
        INSERT INTO thread_starts (id, origin_input, request, started_at) VALUES ('slow', 'input', '{}', 90);
        INSERT INTO threads (id, cwd, system_prompt, model, thinking, speed)
        VALUES ('slow', '/project', '', 'test', 'low', 'standard');
      `)

      expect(positions(db)['slow']).toBe(90)
    }),
  ))
