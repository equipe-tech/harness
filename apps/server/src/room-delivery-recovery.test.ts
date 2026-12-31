import { expect, test } from 'bun:test'

import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect } from 'effect'

import { deliveryRoom, openDelivery, queued, released, timed } from './room-delivery.fixture.ts'
import { startedInput, tagged } from './scenario.test-utils.ts'

const runId = RunId.make('first')
const inputId = InputId.make('room:Review')

const restart = Effect.fnUntraced(function* (
  after: ReadonlyArray<ThreadEventData>,
  archive = false,
) {
  const room = yield* deliveryRoom
  const { target, store, sql } = room

  yield* room.save('Review')

  yield* store.appendBatch(target, [queued(target, 'Review'), ...after])

  yield* sql`UPDATE room_deliveries SET state = 'Sent'`

  const held = after.length > 0 || archive

  if (held) {
    yield* room.save('Marker')

    yield* store.appendBatch(target, [
      queued(target, 'Marker'),
      { _tag: 'InputWithdrawn', inputId: InputId.make('room:Marker') },
    ])
  }

  const server = yield* room.server()
  const resumed = yield* Deferred.make<void>()

  if (archive) {
    yield* server.catalog.archives.archive(target, 1)
  }

  const submitted: Array<InputId> = []

  const delivery = yield* openDelivery(room, server, (request, mentions, options) => {
    submitted.push(request.inputId)

    return server.execution
      .submit(request, mentions, options)
      .pipe(Effect.tap(() => Deferred.succeed(resumed, undefined)))
  })

  yield* held ? delivery.settled('Marker') : Deferred.await(resumed)

  yield* released(server, target)

  expect(yield* room.state('Review')).toEqual({ thread: target, state: 'Sent' })

  return { submitted, events: yield* store.read(target) }
})

test('startup resumes a sent delivery that queued but never started with its original ID', () =>
  timed(
    Effect.gen(function* () {
      const { events, submitted } = yield* restart([])

      expect(submitted).toEqual(['room:Review'])
      expect(tagged(events, 'InputAccepted')).toMatchObject([{ inputId: 'room:Review' }])
      expect(tagged(events, 'InputQueued')).toHaveLength(1)
    }),
  ))

const work = startedInput(InputId.make('work'), runId)
const ended = { _tag: 'RunEnded', runId } as const

const blocked: Array<[string, Array<ThreadEventData>]> = [
  ['a stop', [...work, { _tag: 'RunCancelled', runId }]],
  [
    'a pause',
    [...work, { _tag: 'RunPaused', runId, reason: 'TransportFailed', message: 'Offline.' }],
  ],
  [
    'an open question',
    [
      ...work,
      {
        _tag: 'QuestionAsked',
        runId,
        toolCallId: ToolCallId.make('ask'),
        questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
      },
    ],
  ],
  ['an account change', [{ _tag: 'ProviderAccountChanged', runId }, ended]],
  ['an archive', []],
  ['withdrawal', [{ _tag: 'InputWithdrawn', inputId }]],
  ['acceptance', [{ _tag: 'InputAccepted', inputId, runId }, ended]],
]

test.each(blocked)('recovery of sent input respects %s', (reason, after) =>
  timed(
    Effect.gen(function* () {
      const { events, submitted } = yield* restart(after, reason === 'an archive')

      expect(submitted).toEqual([])

      expect(events).toHaveLength(3 + after.length)
    }),
  ),
)

test('deleting a recipient preserves queued and accepted deliveries but not an unsent one', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store } = room
      const { catalog } = yield* room.server()

      yield* room.save('Accepted')

      yield* room.save('Queued')

      yield* room.save('Pending')

      yield* store.appendBatch(target, [
        queued(target, 'Accepted'),
        { _tag: 'InputAccepted', inputId: InputId.make('room:Accepted'), runId },
        { _tag: 'RunEnded', runId },
        queued(target, 'Queued'),
      ])

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      expect(yield* room.state('Accepted')).toEqual({ thread: target, state: 'Sent' })
      expect(yield* room.state('Queued')).toEqual({ thread: target, state: 'Sent' })
      expect(yield* room.state('Pending')).toEqual({ thread: target, state: 'Left' })
    }),
  ))
