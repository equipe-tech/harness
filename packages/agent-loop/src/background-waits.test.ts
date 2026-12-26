import { SQLiteError } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { Effect } from 'effect'

import { withJournal } from './workspace-change-journal.fixture.ts'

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
