import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { Effect, Layer } from 'effect'

import { openEventDatabase } from './event-schema.ts'
import { ReadSavedHistory } from './schema-update.ts'
import { threadDatabaseWorkers } from './thread-database.ts'
import { withCatalog } from './workspace-change-journal.fixture.ts'

test('repairs missing and incomplete exchange indexes before rebuilding pending receipts', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const workers = yield* Layer.build(threadDatabaseWorkers(filename))
      using db = new Database(filename)

      const definitions = db.query(`
        SELECT sql FROM sqlite_schema WHERE name IN (
          'thread_events_input_settlement', 'thread_events_run_exchange', 'thread_events_response_text'
        ) ORDER BY name
      `)

      const reads: Array<ReturnType<typeof definitions.values>> = []

      const open = openEventDatabase(filename).pipe(
        Effect.provideService(ReadSavedHistory, () =>
          Effect.sync(() => {
            reads.push(definitions.values())
          }),
        ),
        Effect.provide(workers),
        Effect.scoped,
      )

      yield* open

      const original = definitions.values()

      db.exec(`
        INSERT INTO thread_events (thread_id, sequence, payload) VALUES
          ('peer', 1, '{"_tag":"InputQueued","conversation":"origin","inputId":"saved"}'),
          ('peer', 2, 'bad json'),
          ('peer', 3, '{"_tag":"InputQueued","conversation":"origin","inputId":"live"}');
        DROP TABLE pending_participant_inputs;
        DROP INDEX IF EXISTS thread_events_input_settlement;
        CREATE INDEX thread_events_input_settlement ON thread_events (thread_id, sequence)
          WHERE json_valid(payload);
      `)

      const incomplete = definitions.values()

      yield* open

      expect(db.query('SELECT input_id FROM pending_participant_inputs').values()).toEqual([
        ['live'],
      ])

      expect(definitions.values()).toEqual(original)
      expect(reads.splice(0)).toEqual([incomplete])

      db.exec(`
        DROP INDEX thread_events_run_exchange;
        DROP INDEX thread_events_response_text;
      `)

      const missing = definitions.values()

      yield* open

      expect(definitions.values()).toEqual(original)
      expect(reads.splice(0)).toEqual([missing])

      yield* open

      expect(reads).toEqual([])

      db.exec(`
        DROP INDEX thread_events_run_exchange;
        CREATE INDEX thread_events_run_exchange ON thread_events (thread_id, sequence);
      `)

      yield* Effect.scoped(openEventDatabase(filename))

      expect(definitions.values()).toEqual(original)
    }),
  ))
