import { expect, test } from 'bun:test'

import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Deferred, Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { deliveryRoom, openDelivery, queued, released, timed } from './room-delivery.fixture.ts'
import { reply, startedInput, tagged } from './scenario.test-utils.ts'
import { scripted } from './thread-requests.fixture.ts'

const runId = RunId.make('first')
const inputId = InputId.make('room:Review')

const withdrawMarker = Effect.fnUntraced(function* (room: Effect.Success<typeof deliveryRoom>) {
  yield* room.save('Marker')

  yield* room.store.appendBatch(room.target, [
    queued(room.target, 'Marker'),
    { _tag: 'InputWithdrawn', inputId: InputId.make('room:Marker') },
  ])
})

const restart = Effect.fnUntraced(function* (
  after: ReadonlyArray<ThreadEventData>,
  { archive = false, old = false } = {},
) {
  const room = yield* deliveryRoom
  const { target, store, sql } = room

  yield* room.save('Review')

  yield* store.appendBatch(target, [queued(target, 'Review'), ...after])

  yield* sql`UPDATE room_deliveries SET state = 'Sent'`

  if (old) {
    yield* TestClock.adjust('1 hour')

    yield* TestClock.adjust('1 milli')
  }

  const held = after.length > 0 || archive || old

  if (held) {
    yield* withdrawMarker(room)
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

      expect(submitted).toEqual([inputId])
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
      const { events, submitted } = yield* restart(after, { archive: reason === 'an archive' })

      expect(submitted).toEqual([])

      expect(events).toHaveLength(3 + after.length)
    }),
  ),
)

test('startup does not start a sent input queued over an hour ago', () =>
  timed(
    Effect.gen(function* () {
      const { events, submitted } = yield* restart([], { old: true })

      expect(submitted).toEqual([])
      expect(tagged(events, 'InputAccepted')).toEqual([])

      expect(tagged(events, 'InputQueued')).toMatchObject([
        { inputId: 'room:Review' },
        { inputId: 'room:Marker' },
      ])
    }),
  ))

test('startup accepts two queued room inputs in queue order in one run', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store, sql } = room

      yield* room.save('Earlier')

      yield* room.save('Later')

      yield* store.appendBatch(target, [queued(target, 'Earlier'), queued(target, 'Later')])

      yield* sql`UPDATE room_deliveries SET state = 'Sent'`

      yield* withdrawMarker(room)

      const provider = scripted(reply('Done.'))
      const server = yield* room.server(provider)
      const delivery = yield* openDelivery(room, server)

      yield* delivery.settled('Marker')

      yield* released(server, target)

      const events = yield* store.read(target)
      const [ended] = tagged(events, 'RunEnded')

      expect(tagged(events, 'RunEnded')).toHaveLength(1)

      expect(tagged(events, 'InputAccepted')).toMatchObject([
        { inputId: 'room:Earlier', runId: ended?.runId },
        { inputId: 'room:Later', runId: ended?.runId },
      ])

      expect(provider.requestAt(0).messages).toMatchObject([
        { _tag: 'UserMessage', text: expect.stringContaining('  @Search\nEarlier  ') },
        { _tag: 'UserMessage', text: expect.stringContaining('  @Search\nLater  ') },
      ])
    }),
  ))

const delayedBeforeMarker = (delivery: Effect.Success<ReturnType<typeof openDelivery>>) =>
  Effect.raceFirst(Effect.as(delivery.delayed, 'backoff'), delivery.settled('Marker'))

test('startup retries Busy and Unavailable from recovery time without holding another thread', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { source, target, store, sql } = room

      yield* room.save('Review')

      yield* store.append(target, queued(target, 'Review'))

      yield* sql`UPDATE room_deliveries SET state = 'Sent'`

      yield* TestClock.adjust('20 minutes')

      yield* withdrawMarker(room)

      yield* room.save('Other', { thread: source })

      const server = yield* room.server()
      const failures: Array<WorkspaceError['reason']> = ['Busy', 'Unavailable']

      const delivery = yield* openDelivery(room, server, (request, mentions, options) => {
        const reason = request.inputId === inputId ? failures.shift() : undefined

        return reason
          ? Effect.fail(new WorkspaceError({ reason }))
          : server.execution.submit(request, mentions, options)
      })

      expect(yield* delayedBeforeMarker(delivery)).toBe('backoff')
      expect(yield* delivery.settled('Other', source)).toEqual({ thread: source, state: 'Sent' })

      yield* TestClock.adjust('100 millis')

      expect(yield* delayedBeforeMarker(delivery)).toBe('backoff')

      yield* TestClock.adjust('200 millis')

      yield* delivery.settled('Marker')

      yield* released(server, target)

      expect(tagged(yield* store.read(target), 'InputAccepted')).toMatchObject([{ inputId }])
    }),
  ))

test('a recovery retry leaves a newly withdrawn input withdrawn', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store, sql } = room

      yield* room.save('Review')

      yield* store.append(target, queued(target, 'Review'))

      yield* sql`UPDATE room_deliveries SET state = 'Sent'`

      yield* withdrawMarker(room)

      const server = yield* room.server()
      const submitted: Array<InputId> = []

      const delivery = yield* openDelivery(room, server, (request) => {
        submitted.push(request.inputId)

        return Effect.fail(new WorkspaceError({ reason: 'Busy' }))
      })

      expect(yield* delayedBeforeMarker(delivery)).toBe('backoff')

      yield* store.append(target, { _tag: 'InputWithdrawn', inputId })

      yield* TestClock.adjust('100 millis')

      yield* delivery.settled('Marker')

      expect(submitted).toEqual([inputId])
      expect(tagged(yield* store.read(target), 'InputAccepted')).toEqual([])
    }),
  ))

test('a recovery retry starts the earlier queued input after the newest is withdrawn', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store, sql } = room
      const later = InputId.make('room:Later')

      yield* room.save('Earlier')

      yield* room.save('Later')

      yield* store.appendBatch(target, [queued(target, 'Earlier'), queued(target, 'Later')])

      yield* sql`UPDATE room_deliveries SET state = 'Sent'`

      yield* withdrawMarker(room)

      const server = yield* room.server()

      const delivery = yield* openDelivery(room, server, (request, mentions, options) =>
        request.inputId === later
          ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
          : server.execution.submit(request, mentions, options),
      )

      expect(yield* delayedBeforeMarker(delivery)).toBe('backoff')

      yield* store.append(target, { _tag: 'InputWithdrawn', inputId: later })

      yield* TestClock.adjust('100 millis')

      yield* delivery.settled('Marker')

      yield* released(server, target)

      const events = yield* store.read(target)

      expect(tagged(events, 'InputAccepted')).toMatchObject([{ inputId: 'room:Earlier' }])

      expect(tagged(events, 'RunEnded')).toHaveLength(1)
    }),
  ))

test('a withdrawal during a recovery attempt still starts the earlier queued input', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store, sql } = room
      const later = InputId.make('room:Later')

      yield* room.save('Earlier')

      yield* room.save('Later')

      yield* store.appendBatch(target, [queued(target, 'Earlier'), queued(target, 'Later')])

      yield* sql`UPDATE room_deliveries SET state = 'Sent'`

      yield* withdrawMarker(room)

      const server = yield* room.server()

      const delivery = yield* openDelivery(room, server, (request, mentions, options) => {
        const submission = server.execution.submit(request, mentions, options)

        return request.inputId === later
          ? store
              .append(target, { _tag: 'InputWithdrawn', inputId: later })
              .pipe(Effect.orDie, Effect.andThen(submission))
          : submission
      })

      yield* delivery.settled('Marker')

      yield* released(server, target)

      expect(tagged(yield* store.read(target), 'InputAccepted')).toMatchObject([
        { inputId: 'room:Earlier' },
      ])
    }),
  ))

test('a persistently busy recovery gives newer pending input its turn after thirty seconds', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store, sql } = room

      yield* room.save('Review')

      yield* store.append(target, queued(target, 'Review'))

      yield* sql`UPDATE room_deliveries SET state = 'Sent'`

      yield* withdrawMarker(room)

      yield* room.save('Newer')

      const server = yield* room.server()

      const delivery = yield* openDelivery(room, server, (request, mentions, options) =>
        request.inputId === inputId
          ? Effect.fail(new WorkspaceError({ reason: 'Busy' }))
          : server.execution.submit(request, mentions, options),
      )

      expect(yield* delayedBeforeMarker(delivery)).toBe('backoff')
      expect(yield* room.state('Newer')).toEqual({ thread: target, state: 'Sending' })

      yield* TestClock.adjust('30 seconds')

      yield* delivery.settled('Marker')

      expect(yield* delivery.settled('Newer')).toEqual({ thread: target, state: 'Sent' })

      yield* released(server, target)

      expect(tagged(yield* store.read(target), 'InputAccepted')).toMatchObject([
        { inputId },
        { inputId: 'room:Newer' },
      ])
    }),
  ))

test('deleting a recipient preserves queued and accepted deliveries but not withdrawn or unsent ones', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store } = room
      const { catalog } = yield* room.server()

      yield* room.save('Accepted')

      yield* room.save('Queued')

      yield* room.save('Withdrawn')

      yield* room.save('Pending')

      yield* store.appendBatch(target, [
        queued(target, 'Accepted'),
        { _tag: 'InputAccepted', inputId: InputId.make('room:Accepted'), runId },
        { _tag: 'RunEnded', runId },
        queued(target, 'Queued'),
        queued(target, 'Withdrawn'),
        { _tag: 'InputWithdrawn', inputId: InputId.make('room:Withdrawn') },
      ])

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      expect(yield* room.state('Accepted')).toEqual({ thread: target, state: 'Sent' })
      expect(yield* room.state('Queued')).toEqual({ thread: target, state: 'Sent' })

      expect(yield* room.state('Withdrawn')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Withdrawn',
      })

      expect(yield* room.state('Pending')).toEqual({ thread: target, state: 'Left' })
    }),
  ))
