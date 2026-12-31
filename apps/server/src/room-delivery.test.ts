import { expect, test } from 'bun:test'

import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import type { RoomDelivery } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import {
  deliveryRoom,
  failedStartQueue,
  holdRoomSubmit,
  openDelivery,
  pauseEmptyRead,
  placeStartingThread,
  queued,
  rejectedDeliveries,
  released,
  timed,
} from './room-delivery.fixture.ts'
import { delayedSubmit } from './rooms.fixture.ts'
import { reply, startedInput, tagged } from './scenario.test-utils.ts'
import { scripted } from './thread-requests.fixture.ts'

const busy = Effect.fail(new WorkspaceError({ reason: 'Busy' }))

test('a Stop between the delivery check and the submit gate rejects the delayed input', () =>
  timed(
    Effect.gen(function* () {
      const { target, store, delivery, stop } = yield* delayedSubmit

      yield* stop

      yield* delivery.resume

      expect(yield* delivery.settled('Delayed')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Stopped',
      })

      expect((yield* store.read(target)).map(({ _tag }) => _tag)).toEqual([
        'InputQueued',
        'InputAccepted',
        'RunCancelled',
      ])
    }),
  ))

test('delivers exact user input only once to the mentioned thread across concurrent handoffs', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { store, target, source } = room
      const provider = scripted(reply('Received.'))
      const server = yield* room.server(provider)
      const delivery = yield* holdRoomSubmit(room, server)
      const changes = yield* server.execution.changes.subscribe(target)
      const saved = yield* room.save('Check this.')

      yield* delivery.deliver(saved.recipients)

      yield* delivery.started

      yield* delivery.deliver((yield* room.save('Check this.')).recipients)

      expect(yield* room.state('Check this.')).toEqual({ thread: target, state: 'Sending' })
      expect(yield* store.read(target)).toEqual([])
      expect(yield* store.unreadRoomPosts(target)).toBeUndefined()

      yield* delivery.resume

      expect(yield* delivery.changed).toEqual({ room: room.room, post: saved.post.id })

      expect(yield* changes.take).toContain('Interactive')

      yield* released(server, target)

      expect(yield* room.state('Check this.')).toEqual({ thread: target, state: 'Sent' })

      expect(delivery.attempts).toEqual([
        { inputId: InputId.make('room:Check this.'), requestedAt: 0 },
      ])

      expect(yield* store.unreadRoomPosts(source)).toBeUndefined()
      expect(yield* store.read(source)).toEqual([])

      expect(tagged(yield* store.read(target), 'InputQueued')).toMatchObject([
        {
          inputId: 'room:Check this.',
          text: '  @Search\nCheck this.  ',
          mentions: [{ start: 2, end: 9, target: { _tag: 'Thread', thread: target } }],
          delivery: 'Interrupt',
        },
      ])

      expect(provider.requestAt(0).messages).toMatchObject([
        { _tag: 'UserMessage', text: expect.stringContaining('  @Search\nCheck this.  \n\n') },
      ])
    }),
  ))

test('startup recovers a partially delivered post without submitting an accepted input again', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { source, target, store } = room

      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* room.server()
          const { post } = yield* room.save('Review', { both: true })

          yield* server.execution.submit({
            id: source,
            inputId: InputId.make('room:Review:source'),
            text: post.text,
            mentions: post.marks ?? [],
          })

          yield* released(server, source)
        }),
      )

      const server = yield* room.server()
      const submitted: Array<ThreadId> = []

      const delivery = yield* openDelivery(room, server, (request, mentions, options) => {
        submitted.push(request.id)

        return server.execution.submit(request, mentions, options)
      })

      expect(yield* delivery.settled('Review', source)).toEqual({ thread: source, state: 'Sent' })
      expect(yield* delivery.settled('Review')).toEqual({ thread: target, state: 'Sent' })
      expect(submitted).toEqual([target])

      yield* released(server, target)

      expect(tagged(yield* store.read(source), 'InputQueued')).toMatchObject([
        { inputId: 'room:Review:source' },
      ])

      expect(tagged(yield* store.read(target), 'InputQueued')).toMatchObject([
        { inputId: 'room:Review' },
      ])
    }),
  ))

test('a Stop while busy blocks delivery until Send again gives the post a new request time', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { store, target } = room
      const server = yield* room.server()
      const runId = RunId.make('running')

      yield* store.appendBatch(target, startedInput(InputId.make('work'), runId))

      let held = true

      const delivery = yield* openDelivery(room, server, (...args) =>
        held ? busy : server.execution.submit(...args),
      )

      yield* delivery.deliver((yield* room.save('More')).recipients)

      yield* delivery.delayed

      yield* server.execution.cancel(target, runId)

      held = false

      yield* TestClock.adjust('100 millis')

      expect(yield* delivery.settled('More')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Stopped',
      })

      expect(tagged(yield* store.read(target), 'InputQueued')).toMatchObject([{ inputId: 'work' }])
      expect((yield* room.save('More')).recipients).toEqual([])

      yield* delivery.deliver((yield* room.save('More', { resend: true })).recipients)

      expect(yield* delivery.settled('More')).toEqual({ thread: target, state: 'Sent' })

      expect(tagged(yield* store.read(target), 'InputQueued')).toMatchObject([
        { inputId: 'work' },
        { inputId: 'room:More' },
      ])
    }),
  ))

test('a room post leaves an open question to the user and can be resent after the answer', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { store, target } = room
      const server = yield* room.server()
      const delivery = yield* openDelivery(room, server)
      const toolCallId = ToolCallId.make('ask')

      yield* store.append(target, {
        _tag: 'QuestionAsked',
        runId: RunId.make('ask'),
        toolCallId,
        questions: [{ question: 'Which color?', field: 'ShortText', options: [] }],
      })

      yield* delivery.deliver((yield* room.save('Review')).recipients)

      expect(yield* delivery.settled('Review')).toEqual({ thread: target, state: 'Question' })
      expect(projectPendingQuestion(yield* store.read(target))?.toolCallId).toBe(toolCallId)

      yield* server.execution.submit({ id: target, inputId: InputId.make('answer'), text: 'Blue' })

      yield* released(server, target)

      yield* delivery.deliver((yield* room.save('Review', { resend: true })).recipients)

      expect(yield* delivery.settled('Review')).toEqual({ thread: target, state: 'Sent' })

      const events = yield* store.read(target)

      expect(tagged(events, 'QuestionAnswered')).toMatchObject([{ text: 'Blue' }])
      expect(tagged(events, 'InputQueued')).toMatchObject([{ inputId: 'room:Review' }])
    }),
  ))

test('a busy head holds back only its thread for ten minutes and the next post gets its attempt', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { source, target, store } = room
      const server = yield* room.server()

      const delivery = yield* openDelivery(room, server, (request, mentions, options) =>
        request.inputId === 'room:First'
          ? busy
          : server.execution.submit(request, mentions, options),
      )

      yield* delivery.deliver((yield* room.save('First', { both: true })).recipients)

      yield* delivery.delayed

      yield* delivery.deliver((yield* room.save('Second')).recipients)

      expect(yield* delivery.settled('First', source)).toEqual({ thread: source, state: 'Sent' })

      yield* released(server, source)

      yield* TestClock.adjust('599999 millis')

      expect(yield* room.state('First')).toEqual({ thread: target, state: 'Sending' })
      expect(yield* room.state('Second')).toEqual({ thread: target, state: 'Sending' })
      expect(yield* store.read(target)).toEqual([])

      yield* TestClock.adjust('1 milli')

      expect(yield* delivery.settled('First')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Unavailable',
      })

      expect(yield* delivery.settled('Second')).toEqual({ thread: target, state: 'Sent' })

      expect(tagged(yield* store.read(target), 'InputQueued')).toMatchObject([
        { inputId: 'room:Second' },
      ])
    }),
  ))

test('old posts do not start work but an already queued message enters the next run', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store } = room

      yield* room.save('Missing')

      yield* room.save('Saved')

      yield* store.append(target, queued(target, 'Saved'))

      yield* TestClock.adjust('2 hours')

      const provider = scripted(reply('Done.'))
      const server = yield* room.server(provider)
      const delivery = yield* openDelivery(room, server)

      expect(yield* delivery.settled('Missing')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Unavailable',
      })

      expect(yield* delivery.settled('Saved')).toEqual({ thread: target, state: 'Sent' })

      expect(yield* store.read(target)).toMatchObject([
        { _tag: 'InputQueued', inputId: 'room:Saved' },
      ])

      expect(provider.requests).toEqual([])

      yield* server.execution.submit({
        id: target,
        inputId: InputId.make('next'),
        text: 'Continue',
      })

      yield* released(server, target)

      expect(provider.requestAt(0).messages).toMatchObject([
        { _tag: 'UserMessage', text: expect.stringContaining('  @Search\nSaved  \n\n') },
        { _tag: 'UserMessage', text: 'Continue' },
      ])
    }),
  ))

test.each([
  { failure: 'WorktreeMissing', reason: 'Checkout' },
  { failure: 'InvalidSettings', reason: 'Settings' },
  { failure: 'InvalidAccount', reason: 'Settings' },
  { failure: 'NotFound', reason: 'Unavailable' },
] satisfies Array<{ failure: WorkspaceError['reason']; reason: RoomDelivery['reason'] }>)(
  'a placed start with $failure fails both queued posts without waiting',
  ({ failure, reason }) =>
    timed(
      Effect.gen(function* () {
        const { room, id, delivery } = yield* failedStartQueue(failure)
        const expected: RoomDelivery = { thread: id, state: 'Failed', reason }

        yield* Effect.raceFirst(delivery.delayed, delivery.changed)

        expect(yield* room.state('First', id)).toEqual(expected)
        expect(yield* delivery.settled('Later', id)).toEqual(expected)
        expect(yield* room.store.read(id)).toEqual([])
      }),
    ),
)

test('a retried placed start takes its own first task before the room message', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { store } = room
      const server = yield* room.server()
      const delivery = yield* openDelivery(room, server)
      const { first, retry } = yield* placeStartingThread(room, server)
      const { id } = first

      yield* server.catalog.starts.settle(id, 'InvalidSettings')

      yield* retry

      yield* delivery.deliver((yield* room.save('More', { thread: id })).recipients)

      yield* Effect.raceFirst(delivery.delayed, delivery.changed)

      expect(yield* room.state('More', id)).toEqual({ thread: id, state: 'Sending' })
      expect(yield* store.read(id)).toEqual([])

      yield* server.execution.submit(first)

      yield* released(server, id)

      yield* server.catalog.starts.settle(id, null)

      yield* TestClock.adjust('100 millis')

      expect(yield* delivery.settled('More', id)).toEqual({ thread: id, state: 'Sent' })

      expect(tagged(yield* store.read(id), 'InputQueued')).toMatchObject([
        { inputId: 'first' },
        { inputId: 'room:More' },
      ])
    }),
  ))

test('startup resumes the queued input after a move and never reuses a withdrawn ID', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store } = room

      yield* room.save('Withdrawn')

      yield* room.save('Resume')

      yield* store.appendBatch(target, [
        queued(target, 'Withdrawn'),
        { _tag: 'InputWithdrawn', inputId: InputId.make('room:Withdrawn') },
        queued(target, 'Resume'),
      ])

      yield* room.policy.group({ action: 'remove', project: room.project, threads: [target] })

      const server = yield* room.server()
      const delivery = yield* openDelivery(room, server)

      expect(yield* delivery.settled('Withdrawn')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Withdrawn',
      })

      expect((yield* room.save('Withdrawn', { resend: true })).recipients).toEqual([])
      expect(yield* delivery.settled('Resume')).toEqual({ thread: target, state: 'Sent' })

      yield* released(server, target)

      const events = yield* store.read(target)

      expect(tagged(events, 'InputQueued')).toHaveLength(2)
      expect(tagged(events, 'InputAccepted')).toMatchObject([{ inputId: 'room:Resume' }])
    }),
  ))

test('a post handed over while the last empty read finishes is not lost', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const server = yield* room.server()
      const delivery = yield* pauseEmptyRead(room, server)

      yield* delivery.deliver((yield* room.save('Late')).recipients)

      yield* delivery.finish

      expect(yield* delivery.settled('Late')).toEqual({ thread: room.target, state: 'Sent' })
    }),
  ))

test('startup acknowledges but does not run an input queued before a Stop', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store } = room
      const runId = RunId.make('running')

      yield* room.save('Pending')

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('work'), runId),
        queued(target, 'Pending'),
        { _tag: 'RunCancelled', runId },
      ])

      const server = yield* room.server()
      const delivery = yield* openDelivery(room, server)

      expect(yield* delivery.settled('Pending')).toEqual({ thread: target, state: 'Sent' })

      yield* released(server, target)

      expect((yield* store.read(target)).at(-1)).toMatchObject({ _tag: 'RunCancelled' })
    }),
  ))

test('delivery skips a member who left and distinguishes checkout, settings and repeated refusal', () =>
  timed(
    Effect.gen(function* () {
      const { room, delivery } = yield* rejectedDeliveries
      const { target, source } = room

      expect(yield* delivery.settled('Queued')).toEqual({ thread: target, state: 'Sent' })
      expect(yield* delivery.settled('Checkout', source)).toEqual({ thread: source, state: 'Left' })

      expect(yield* delivery.settled('Checkout')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Checkout',
      })

      expect(yield* delivery.settled('Account')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Settings',
      })

      expect(yield* delivery.settled('Refused')).toEqual({
        thread: target,
        state: 'Failed',
        reason: 'Unavailable',
      })

      expect(yield* delivery.settled('Recovered')).toEqual({ thread: target, state: 'Sent' })

      expect(tagged(yield* room.store.read(target), 'InputQueued')).toMatchObject([
        { inputId: 'room:Queued' },
        { inputId: 'room:Recovered' },
      ])
    }),
  ))
