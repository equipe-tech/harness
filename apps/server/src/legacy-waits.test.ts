import { expect, test } from 'bun:test'

import { threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  parkedRun,
  savedRun,
  scriptedProvider,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { appendEvents, pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { ended, fromPeer, sent } from './thread-requests.events.fixture.ts'
import { projectPair, requestServer } from './thread-requests.fixture.ts'

const request = InputId.make('check')
const working = RunId.make('working')

const withoutTable = (database: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`DROP TRIGGER request_waits_track`.pipe(Effect.andThen(sql`DROP TABLE request_waits`)),
  ).pipe(Effect.provide(threadDatabaseWriter(database)))

const builds = [
  { build: 'before the wake table existed', restore: withoutTable },
  { build: 'after a downgrade', restore: () => Effect.void },
]

const asked: ThreadEventData = {
  _tag: 'QuestionAsked',
  runId: working,
  toolCallId: ToolCallId.make('ask'),
  questions: [{ question: 'Which account?', field: 'ShortText', options: [] }],
}

const parkedSender = Effect.fnUntraced(function* (
  sender: ReadonlyArray<ThreadEventData>,
  recipient: ReadonlyArray<ThreadEventData>,
  restore: (typeof builds)[number]['restore'] = withoutTable,
) {
  const pair = yield* projectPair
  const { database, source, target } = pair

  yield* appendEvents(database, source, [
    ...parkedRun({ wait: request }),
    sent(savedRun, target, request, false),
    ...sender,
  ])

  yield* appendEvents(database, target, [...fromPeer(request, working, source), ...recipient])

  yield* restore(database)

  return pair
})

test.each(builds)(
  'a user message that ends a wait saved $build does not lose the answer',
  ({ restore }) =>
    run(
      Effect.gen(function* () {
        const { database, directory, source, target } = yield* parkedSender([], [], restore)
        const finish = yield* Deferred.make<void>()

        const provider = scriptedProvider(
          Array.from(
            { length: 4 },
            () =>
              ({ threadId }: { readonly threadId: string }) =>
                threadId === target
                  ? Stream.fromEffectDrain(Deferred.await(finish)).pipe(
                      Stream.concat(reply('Checked.')()),
                    )
                  : reply('Noted.')(),
          ),
        )

        const { execution, store } = yield* requestServer(database, directory, provider)

        yield* execution.submit({ id: source, inputId: InputId.make('hello'), text: 'How is it?' })

        const stopped = yield* pollUntil(
          store.read(source),
          (history) => tagged(history, 'RunEnded').length === 1 && !execution.agentBusy(source),
        )

        expect(tagged(stopped, 'ToolCallFinished')).toMatchObject([
          { toolCallId: 'wait', outcome: { _tag: 'Cancelled' } },
        ])

        yield* Deferred.succeed(finish, undefined)

        const events = yield* pollUntil(
          store.read(source),
          (history) => tagged(history, 'RunEnded').length === 2 && !execution.agentBusy(source),
        )

        expect(tagged(events, 'InputQueued').at(-1)).toMatchObject({
          origin: { request, kind: 'Outcome' },
          text: expect.stringContaining('Checked.'),
        })
      }),
    ),
)

test('a saved wait that an older build ended on a question still brings the outcome', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, target } = yield* parkedSender(
        [
          {
            _tag: 'ToolCallFinished',
            runId: savedRun,
            toolCallId: ToolCallId.make('wait'),
            outcome: { _tag: 'Completed', content: '{"request":"check","status":"waiting"}' },
          },
          ended(savedRun),
        ],
        [asked],
      )

      const provider = scriptedProvider([reply('Checked.'), reply('Noted.'), reply('Noted.')])
      const { execution, store } = yield* requestServer(database, directory, provider)

      yield* execution.submit({ id: target, inputId: InputId.make('answer'), text: 'The first.' })

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunEnded').length === 2 && !execution.agentBusy(source),
      )

      expect(tagged(events, 'InputQueued').at(-1)).toMatchObject({
        origin: { request, kind: 'Outcome' },
        text: expect.stringContaining('taken_over'),
      })
    }),
  ))

test.each(builds)(
  'a wait saved $build stays parked while the recipient asks the user',
  ({ restore }) =>
    run(
      Effect.gen(function* () {
        const { database, directory, source, target } = yield* parkedSender([], [asked], restore)
        const provider = scriptedProvider([reply('Checked.'), reply('Noted.')])
        const { execution, store } = yield* requestServer(database, directory, provider)

        yield* pollUntil(
          store.read(source),
          (history) => tagged(history, 'ThreadRequestProgress').length > 0,
        )

        yield* Effect.sleep('300 millis')

        expect(tagged(yield* store.read(source), 'ToolCallFinished')).toEqual([])

        yield* execution.submit({ id: target, inputId: InputId.make('answer'), text: 'The first.' })

        const events = yield* pollUntil(
          store.read(source),
          (history) => tagged(history, 'RunEnded').length === 1 && !execution.agentBusy(source),
        )

        expect(tagged(events, 'ToolCallFinished')).toMatchObject([
          { outcome: { _tag: 'Completed', content: expect.stringContaining('taken_over') } },
        ])

        expect(tagged(events, 'InputQueued')).toHaveLength(1)

        const settled = yield* pollUntil(
          store.read(source),
          (history) => tagged(history, 'ThreadNotificationSkipped').length > 0,
        )

        expect(tagged(settled, 'ThreadNotificationSkipped')).toMatchObject([{ request }])
      }),
    ),
)
