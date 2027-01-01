import { expect, test } from 'bun:test'

import { RoomPostId } from '@harness/contracts/room'
import type { RoomId, RoomSummary } from '@harness/contracts/room'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { addressed, liveRooms } from './rooms.fixture.ts'

const broadcast = ({ project, group, room }: RoomSummary & { room: RoomId }, text: string) => ({
  room,
  project,
  group,
  text,
  post: RoomPostId.make(text),
  mentions: [],
})

const nextRead = TestClock.adjust('100 millis')

const unavailable: Statement.Transformer = (statement, sql) =>
  Effect.succeed(
    statement.compile()[0].includes('SELECT project, group_id')
      ? sql`SELECT * FROM unavailable_summaries`
      : statement,
  )

test('closing Rooms interrupts a signaled refresh still reading the summaries', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const started = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()
      let hold = false

      const block: Statement.Transformer = (statement) =>
        hold && statement.compile()[0].includes('SELECT project, group_id')
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            )
          : Effect.succeed(statement)

      yield* Effect.gen(function* () {
        const { rooms } = yield* liveRooms(room).pipe(
          Effect.provideService(Statement.CurrentTransformer, block),
        )

        hold = true

        yield* rooms.requestRefresh

        yield* Deferred.await(started)
      }).pipe(Effect.scoped)

      expect(Deferred.isDoneUnsafe(interrupted)).toBe(true)
    }),
  ))

test('a failed summary refresh retries and publishes the committed change without a new write', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { rooms, execution } = yield* liveRooms(room)
      const workspace = yield* execution.changes.subscribeWorkspace(() => true)
      const changed = yield* Effect.forkChild(workspace.take)

      yield* rooms
        .change({
          project: room.project,
          group: room.group,
          action: { _tag: 'TurnOff', room: room.room, sequence: 0 },
        })
        .pipe(Effect.provideService(Statement.CurrentTransformer, unavailable))

      expect(rooms.summaries).toEqual([{ project: room.project, group: room.group }])

      yield* TestClock.adjust('1 second')

      expect(rooms.summaries).toEqual([])
      expect(changed.pollUnsafe()).toMatchObject({ _tag: 'Success' })
    }),
  ))

test('turning on an existing room restores the hidden log when a removed project returns', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { project, group } = room
      const target = { project, group }
      const { rooms, catalog } = yield* liveRooms(room)
      const saved = yield* rooms.post(broadcast(room, 'Keep'))
      const pull = yield* Stream.toPull(rooms.watch(target))
      const initial = yield* pull

      expect(initial).toMatchObject([{ _tag: 'Opened', posts: [saved] }])

      yield* catalog.removeProject(project, 1)

      yield* rooms.refresh

      yield* nextRead

      expect(yield* pull).toEqual([{ _tag: 'Off' }])

      expect(rooms.summaries).toEqual([])

      expect(yield* Effect.flip(rooms.read({ ...target, limit: 1 }))).toMatchObject({
        reason: 'Off',
      })

      yield* catalog.addProject(project)

      yield* rooms.change({ ...target, action: { _tag: 'TurnOn' } })

      yield* nextRead

      expect(rooms.summaries).toEqual([target])
      expect(yield* pull).toEqual(initial)
    }),
  ))

test('an opening snapshot and concurrent posts join once, then settings, closing and reopening stay live', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { rooms } = yield* liveRooms(room)
      const { project, group } = room
      const target = { project, group }
      const oldest = yield* rooms.post(broadcast(room, 'first'))
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const inPage: Statement.Transformer = (statement) =>
        statement.compile()[0].includes('FROM room_posts p')
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(statement),
            )
          : Effect.succeed(statement)

      const pull = yield* Stream.toPull(rooms.watch(target))

      const initial = yield* Effect.forkChild(
        pull.pipe(Effect.provideService(Statement.CurrentTransformer, inPage)),
      )

      yield* Deferred.await(started)

      yield* rooms
        .post(broadcast(room, 'second'))
        .pipe(Effect.ensuring(Deferred.succeed(release, undefined)))

      expect(yield* Fiber.join(initial)).toEqual([
        {
          _tag: 'Opened',
          settings: { collaboration: true, budget: { preset: 'interactive', limit: 32, used: 0 } },
          room: room.room,
          posts: [oldest],
          hasOlder: false,
          total: 1,
        },
      ])

      const pending = yield* Effect.forkChild(pull, { startImmediately: true })

      yield* TestClock.adjust('50 millis')

      yield* rooms.post(broadcast(room, 'third'))

      yield* TestClock.adjust('50 millis')

      expect(yield* Fiber.join(pending)).toMatchObject([
        {
          _tag: 'Posted',
          posts: [
            { sequence: 2, text: 'second' },
            { sequence: 3, text: 'third' },
          ],
          total: 3,
        },
      ])

      yield* room.allow(false)

      yield* rooms.refresh

      yield* nextRead

      expect(yield* pull).toEqual([
        {
          _tag: 'Changed',
          settings: { collaboration: false, budget: { preset: 'interactive', limit: 32, used: 0 } },
        },
      ])

      yield* rooms.change({ ...target, action: { _tag: 'TurnOff', room: room.room, sequence: 3 } })

      yield* nextRead

      expect(yield* pull).toEqual([{ _tag: 'Off' }])

      yield* rooms.change({ ...target, action: { _tag: 'TurnOn' } })

      yield* nextRead

      expect(yield* pull).toEqual([
        {
          _tag: 'Opened',
          settings: { collaboration: false, budget: { preset: 'interactive', limit: 32, used: 0 } },
          room: expect.any(String),
          posts: [],
          hasOlder: false,
          total: 0,
        },
      ])
    }),
  ))

test('an undrained subscriber catches up with only the newest page and can page back', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { rooms } = yield* liveRooms(room)
      const target = { project: room.project, group: room.group }

      yield* rooms.change({ ...target, action: { _tag: 'TurnOff', room: room.room, sequence: 0 } })

      const pull = yield* Stream.toPull(rooms.watch(target))

      expect(yield* pull).toEqual([{ _tag: 'Off' }])

      yield* rooms.change({ ...target, action: { _tag: 'TurnOn' } })

      yield* nextRead

      const { room: reopened } = yield* rooms.read({ ...target, limit: 1 })

      expect(yield* pull).toMatchObject([{ _tag: 'Opened', room: reopened, total: 0 }])

      for (let sequence = 1; sequence <= 51; sequence++) {
        yield* rooms.post(broadcast({ ...target, room: reopened }, String(sequence)))
      }

      yield* nextRead

      const [frame] = yield* pull

      expect(frame).toMatchObject({ _tag: 'Opened', total: 51, hasOlder: true })

      const posts = frame._tag === 'Opened' ? frame.posts : []

      expect(posts[0]?.sequence).toBe(2)
      expect(posts.at(-1)?.sequence).toBe(51)

      expect(yield* rooms.read({ ...target, before: 2, limit: 50 })).toMatchObject({
        posts: [{ sequence: 1, text: '1' }],
        hasOlder: false,
        total: 51,
      })
    }),
  ))

test('a delivery that finishes after the posted frame reaches the same feed as a change', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target } = room
      const paused = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const beforeDelivery: Statement.Transformer = (statement) =>
        statement.compile()[0].includes('UPDATE room_deliveries')
          ? Deferred.succeed(paused, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(statement),
            )
          : Effect.succeed(statement)

      const { rooms } = yield* liveRooms(room).pipe(
        Effect.provideService(Statement.CurrentTransformer, beforeDelivery),
      )

      const pull = yield* Stream.toPull(rooms.watch(room))

      yield* pull

      const post = yield* rooms.post(addressed(room, 'Go'))

      yield* Deferred.await(paused)

      yield* nextRead

      expect(yield* pull).toMatchObject([
        {
          _tag: 'Posted',
          posts: [{ id: post.id, deliveries: [{ thread: target, state: 'Sending' }] }],
        },
      ])

      yield* Deferred.succeed(release, undefined)

      yield* nextRead

      expect(yield* pull).toEqual([
        { _tag: 'Delivered', post: post.id, deliveries: [{ thread: target, state: 'Sent' }] },
      ])
    }),
  ))

const pauseDeliveryRead: Statement.Transformer = (statement) =>
  statement.compile()[0].includes('FROM room_deliveries d JOIN room_posts')
    ? Effect.never
    : Effect.succeed(statement)

test('deleting a recipient updates a pending post loaded only through an older page', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target } = room

      const { rooms, catalog } = yield* liveRooms(room).pipe(
        Effect.provideService(Statement.CurrentTransformer, pauseDeliveryRead),
      )

      const post = yield* rooms.post(addressed(room, 'Older'))

      for (let sequence = 2; sequence <= 51; sequence++) {
        yield* rooms.post(broadcast(room, String(sequence)))
      }

      const pull = yield* Stream.toPull(rooms.watch(room))

      expect(yield* pull).toMatchObject([{ _tag: 'Opened', total: 51, hasOlder: true }])
      expect(yield* rooms.read({ ...room, before: 2, limit: 50 })).toMatchObject({ posts: [post] })

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      yield* rooms.refresh

      yield* room.allow(false)

      yield* nextRead

      expect(yield* pull).toContainEqual({
        _tag: 'Delivered',
        post: post.id,
        deliveries: [{ thread: target, state: 'Left' }],
      })
    }),
  ))

test('deleting the recipient changes the pending delivery even without a worker receipt', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target } = room

      const { rooms, catalog } = yield* liveRooms(room).pipe(
        Effect.provideService(Statement.CurrentTransformer, pauseDeliveryRead),
      )

      const post = yield* rooms.post(addressed(room, 'Pending'))
      const pull = yield* Stream.toPull(rooms.watch(room))

      expect(yield* pull).toMatchObject([{ _tag: 'Opened', posts: [post] }])

      yield* catalog.deletions.remove(target, yield* catalog.deletions.snapshot(target), null)

      yield* rooms.refresh

      yield* nextRead

      expect(yield* pull).toEqual([
        { _tag: 'Delivered', post: post.id, deliveries: [{ thread: target, state: 'Left' }] },
      ])
    }),
  ))
