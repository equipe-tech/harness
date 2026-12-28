import { expect, test } from 'bun:test'

import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { ThreadStore } from './thread-store.ts'
import { open, withCatalog } from './workspace-change-journal.fixture.ts'

const source = ThreadId.make('source')
const runId = RunId.make('run')

const sent = (request: string, notify = true): ThreadEventData => ({
  _tag: 'ThreadRequested',
  runId,
  toolCallId: ToolCallId.make('send-' + request),
  target: ThreadId.make('client'),
  request: InputId.make(request),
  text: request,
  notify,
})

const closed = (
  request: string,
  status: 'completed' | 'unavailable' = 'completed',
): ThreadEventData => ({ _tag: 'ThreadRequestClosed', request: InputId.make(request), status })

const waited = (request: string, content: string): ReadonlyArray<ThreadEventData> => {
  const toolCallId = ToolCallId.make('wait-' + request)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make('response'),
      item: { _tag: 'ToolCall', toolCallId, name: 'wait_thread', arguments: { request } },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Completed', content } },
  ]
}

const legacy: ReadonlyArray<ThreadEventData> = [
  sent('silent-asked', false),
  ...waited('silent-asked', '{"request":"silent-asked","status":"waiting"}'),
  sent('silent-stale', false),
  ...waited('silent-stale', '{"request":"silent-stale","status":"waiting"}'),
  closed('silent-stale'),
  sent('silent-parked', false),
  closed('silent-parked', 'unavailable'),
  ...waited('silent-parked', '').slice(0, 2),
  sent('silent-unstarted', false),
  ...waited('silent-unstarted', '').slice(0, 1),
]

const history: ReadonlyArray<ThreadEventData> = [
  sent('open'),
  sent('silent', false),
  sent('ready'),
  closed('ready'),
  sent('asked'),
  ...waited('asked', '{"request":"asked","status":"waiting"}'),
  closed('asked'),
  sent('waited'),
  closed('waited'),
  ...waited('waited', JSON.stringify({ request: 'waited', answer: 'x'.repeat(4096) })),
  sent('unavailable'),
  closed('unavailable', 'unavailable'),
  sent('skipped'),
  closed('skipped'),
  { _tag: 'ThreadNotificationSkipped', request: InputId.make('skipped') },
  sent('accepted'),
  closed('accepted'),
  { _tag: 'InputAccepted', inputId: InputId.make('outcome:accepted'), runId },
  ...legacy,
]

test('an upgrade awaits only the outcomes that an older build still owed', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      yield* ThreadStore.use((store) => store.appendBatch(source, history)).pipe(
        Effect.provide(ThreadStore.sqlite(filename)),
      )

      yield* open(filename, (_read, db) =>
        Effect.sync(() => db.exec('DROP TRIGGER request_waits_track; DROP TABLE request_waits;')),
      )

      yield* open(filename, (_read, db) =>
        Effect.sync(() => {
          expect(
            db.query('SELECT request FROM request_waits ORDER BY request').values().flat(),
          ).toEqual(['asked', 'open', 'ready', 'silent-asked', 'silent-parked'])
        }),
      )
    }),
  ))

const inspectRows = (filename: string) =>
  open(filename, (_read, db) =>
    Effect.sync(() =>
      db.query('SELECT thread_id, request FROM request_waits ORDER BY thread_id, request').values(),
    ),
  )

test('an upgrade awaits nothing for an archived sender', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const archived = ThreadId.make('archived')

      yield* ThreadStore.use((store) =>
        Effect.all([
          store.appendBatch(source, [sent('kept'), closed('kept')]),
          store.appendBatch(archived, [sent('open'), sent('ready'), closed('ready')]),
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

      yield* open(filename, (_read, db) =>
        Effect.sync(() =>
          db.exec(`
            ALTER TABLE threads ADD COLUMN archived_at INTEGER;
            INSERT INTO threads (id, archived_at) VALUES ('source', NULL), ('archived', 5);
            DROP TRIGGER request_waits_track;
            DROP TABLE request_waits;
          `),
        ),
      )

      expect(yield* inspectRows(filename)).toEqual([['source', 'kept']])
    }),
  ))

test('repairing the trigger settles and adds the rows that it missed and keeps the others', () =>
  withCatalog((filename) =>
    Effect.gen(function* () {
      const accepted = InputId.make('outcome:accepted')

      yield* ThreadStore.use((store) =>
        store.appendBatch(source, [
          sent('accepted'),
          sent('skipped'),
          sent('unavailable'),
          closed('unavailable', 'unavailable'),
        ]),
      ).pipe(Effect.provide(ThreadStore.sqlite(filename)))

      yield* open(filename, (_read, db) =>
        Effect.sync(() => {
          db.exec('DROP TRIGGER request_waits_track')

          const missed: ReadonlyArray<ThreadEventData> = [
            closed('accepted'),
            { _tag: 'InputAccepted', inputId: accepted, runId },
            closed('skipped'),
            { _tag: 'ThreadNotificationSkipped', request: InputId.make('skipped') },
            sent('late'),
          ]

          missed.forEach((event, index) =>
            db
              .query('INSERT INTO thread_events (thread_id, sequence, payload) VALUES (?, ?, ?)')
              .run(source, index + 5, JSON.stringify(event)),
          )
        }),
      )

      expect(yield* inspectRows(filename)).toEqual([
        ['source', 'late'],
        ['source', 'unavailable'],
      ])
    }),
  ))
