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
