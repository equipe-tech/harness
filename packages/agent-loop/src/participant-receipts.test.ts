import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { ThreadStore } from './thread-store.ts'
import { withCatalog } from './workspace-change-journal.fixture.ts'

const first = ThreadId.make('first')
const second = ThreadId.make('second')
const inputId = InputId.make('review')
const other = InputId.make('other')
const runId = RunId.make('prior')

const queued = {
  _tag: 'InputQueued',
  inputId,
  delivery: 'FollowUp',
  text: 'Review.',
  attachments: [],
  mentions: [],
} as const

const directed = { ...queued, conversation: ThreadId.make('origin') }

const pending = (db: Database) =>
  db.query('SELECT thread_id, input_id FROM pending_participant_inputs ORDER BY 1, 2').values()

test('settles only the matching directed receipt and forgets deleted histories', () =>
  withCatalog((filename) =>
    ThreadStore.use((store) =>
      Effect.gen(function* () {
        using db = new Database(filename)

        yield* store.appendBatch(first, [directed, { ...directed, inputId: other }])

        yield* store.appendBatch(second, [directed, { ...queued, inputId: other }])

        yield* store.append(first, { _tag: 'InputAccepted', inputId, runId })

        expect(pending(db)).toEqual([
          ['first', 'other'],
          ['second', 'review'],
        ])

        yield* store.append(first, { _tag: 'InputWithdrawn', inputId: other })

        expect(pending(db)).toEqual([['second', 'review']])

        db.run('DELETE FROM thread_events WHERE thread_id = ?', [second])

        expect(pending(db)).toEqual([])
      }),
    ).pipe(Effect.provide(ThreadStore.sqlite(filename))),
  ))

test('rebuilds missing receipt tracking from history without reviving settled or private inputs', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const withdrawn = InputId.make('withdrawn')

      yield* ThreadStore.use((store) =>
        store.appendBatch(first, [
          directed,
          { ...directed, inputId: withdrawn },
          { ...directed, inputId: other },
          { ...queued, inputId: InputId.make('private') },
          { _tag: 'InputAccepted', inputId, runId },
          { _tag: 'InputWithdrawn', inputId: withdrawn },
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

      using db = new Database(filename)

      db.run('DROP TABLE IF EXISTS pending_participant_inputs')

      const open = Effect.void.pipe(Effect.provide(ThreadStore.sqlite(filename)))

      yield* open

      expect(pending(db)).toEqual([['first', 'other']])

      db.run('DROP TRIGGER pending_participant_inputs_settle')

      db.run(`INSERT INTO thread_events (thread_id, sequence, payload)
        VALUES ('first', 7, '{"_tag":"InputWithdrawn","inputId":"other"}')`)

      yield* open

      expect(pending(db)).toEqual([])
    }),
  ))
