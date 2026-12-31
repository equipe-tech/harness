import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost, turnOnRoom } from '@harness/agent-loop/room-posts'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { RoomId } from '@harness/contracts/room'
import { Deferred, Effect, Fiber, Queue } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { createThread, pollUntil } from './scenario.test-utils.ts'
import { makeThreadWatches } from './thread-watches.ts'

type Room = Effect.Success<typeof deliveryRoom>

const runId = RunId.make('listen')

const input = {
  _tag: 'InputQueued',
  inputId: InputId.make('user'),
  text: 'Go',
  delivery: 'Interrupt',
  mentions: [],
  attachments: [],
} as const

const ready = Effect.fnUntraced(function* (
  { sql, store }: Room,
  threadId: ThreadId,
  room: RoomId,
  id: number,
  deadline: number,
) {
  yield* savedWatches(sql).save({
    threadId,
    id,
    runId,
    name: 'Room: Build',
    watch: { startedAt: 0, deadline, target: { kind: 'room', room, until: 'post' } },
  })

  yield* store.append(threadId, { _tag: 'RunEnded', runId })
})

const host = (settled: (id: ThreadId) => void = () => undefined) => ({
  changed: () => undefined,
  settled,
  verify: () => Effect.void,
})

test('startup restores deadlines and retries a failed recheck without holding up another room', () =>
  timed(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { database, project, policy, sql, room, source, target, store } = fixture
      const other = yield* createThread(database, project)
      const peer = yield* createThread(database, project)

      const { groups } = yield* policy.group({
        action: 'create',
        project,
        name: 'Other',
        threads: [other, peer],
      })

      const second = yield* turnOnRoom(sql, {
        project,
        group: groups.find(({ name }) => name === 'Other')?.id ?? 'missing',
      })

      yield* savePost(sql, {
        threadId: source,
        runId,
        post: RoomPostId.make('unread'),
        text: 'Ready',
      })

      yield* ready(fixture, target, room, 31, 60_000)

      yield* savePost(sql, {
        threadId: other,
        runId,
        post: RoomPostId.make('other-unread'),
        text: 'Ready',
      })

      yield* ready(fixture, other, second.room, 32, 10_000)

      yield* ready(fixture, peer, second.room, 33, 60_000)

      yield* sql`CREATE TRIGGER refuse_room_wake BEFORE UPDATE OF watch ON background_waits
        WHEN NEW.id = 31 AND json_extract(NEW.watch, '$.outcome.result') = 'met'
        BEGIN SELECT RAISE(ABORT, 'try again'); END`

      const clock = yield* TestClock.testClockWith(Effect.succeed)
      const settled = yield* Queue.unbounded<ThreadId>()

      const watches = yield* makeThreadWatches(
        database,
        () => Effect.never,
        host((id) => Queue.offerUnsafe(settled, id)),
      )

      yield* Effect.forkScoped(watches.resume)

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => clock.stateUnsafe().sleeps),
          (sleeps) => sleeps.some(([at]) => at === 30_000),
        ),
      )

      expect(watches.list(other)).toMatchObject([{ id: 32 }])
      expect(yield* Queue.take(settled)).toBe(peer)

      yield* TestClock.adjust(10_000)

      expect(yield* Queue.take(settled)).toBe(other)

      expect(yield* store.backgroundWaits(other)).toMatchObject([
        { watch: { outcome: { result: 'timedOut', finishedAt: 10_000 } } },
      ])

      yield* sql`DROP TRIGGER refuse_room_wake`

      yield* TestClock.adjust(20_000)

      expect(yield* Queue.take(settled)).toBe(target)

      expect(yield* store.backgroundWaits(target)).toMatchObject([
        { watch: { outcome: { result: 'met', finishedAt: 30_000 } } },
      ])
    }),
  ))

test('user input wakes only the affected room feed', () =>
  timed(
    Effect.gen(function* () {
      const { database, project, room, source, store } = yield* deliveryRoom
      const outside = yield* createThread(database, project)
      const scopes = yield* Queue.unbounded<RoomId | undefined>()
      const watches = yield* makeThreadWatches(database, () => Effect.never, host())

      yield* watches.rooms.subscribe((id) => Queue.offerUnsafe(scopes, id))

      watches.rooms.observe(outside, yield* store.append(outside, input))

      watches.rooms.observe(source, yield* store.append(source, input))

      expect(yield* Queue.take(scopes)).toBe(room)
    }),
  ))

test('a committed reset matches a saved listener before any timer is installed', () =>
  timed(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { database, room, sql, source, target, store } = fixture
      const settled = yield* Queue.unbounded<ThreadId>()

      const watches = yield* makeThreadWatches(
        database,
        () => Effect.never,
        host((id) => Queue.offerUnsafe(settled, id)),
      )

      const scopes = yield* Queue.unbounded<RoomId | undefined>()

      yield* watches.rooms.subscribe((id) => Queue.offerUnsafe(scopes, id))

      yield* sql`
        WITH RECURSIVE previous(id) AS (
          SELECT 1 UNION ALL SELECT id + 1 FROM previous WHERE id < 32
        )
        INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
        SELECT ${source}, id, ${room}, ${target}, id, 0 FROM previous
      `

      yield* ready(fixture, target, room, 31, 60_000)

      expect(
        (yield* savePost(sql, {
          threadId: source,
          runId,
          post: RoomPostId.make('unread'),
          text: 'Ready',
        })).met,
      ).toEqual([])

      expect(watches.list(target)).toEqual([])

      watches.rooms.observe(source, yield* store.append(source, input))

      yield* Queue.take(scopes)

      expect(yield* Queue.poll(settled)).toMatchObject({ value: target })

      expect(yield* store.backgroundWaits(target)).toMatchObject([
        { watch: { outcome: { result: 'met' } } },
      ])
    }),
  ))

test('a room read without watches does not take the writer to check for wakes', () =>
  timed(
    Effect.gen(function* () {
      const { database, room, store, sql, source, target } = yield* deliveryRoom
      const scopes = yield* Queue.unbounded<RoomId | undefined>()
      let checked = false

      const probe: Statement.Transformer = (statement) => {
        if (statement.compile()[0].includes('WITH listeners AS MATERIALIZED')) {
          checked = true
        }

        return Effect.succeed(statement)
      }

      const watches = yield* makeThreadWatches(database, () => Effect.never, host()).pipe(
        Effect.provideService(Statement.CurrentTransformer, probe),
      )

      yield* watches.rooms.subscribe((id) => Queue.offerUnsafe(scopes, id))

      yield* savePost(sql, {
        threadId: source,
        runId,
        post: RoomPostId.make('post'),
        text: 'Ready',
      })

      const read = {
        _tag: 'RoomPostsRead',
        room,
        runId,
        through: 1,
        older: 0,
        posts: [{ author: source, sequence: 1, postedAt: 0, text: 'Ready' }],
      } as const

      watches.rooms.observe(target, yield* store.append(target, read))

      expect(yield* Queue.take(scopes)).toBe(room)
      expect(checked).toBe(false)
    }),
  ))

const unreadListener = Effect.gen(function* () {
  const fixture = yield* deliveryRoom
  const { sql, room, source, target } = fixture

  yield* savePost(sql, {
    threadId: source,
    runId,
    post: RoomPostId.make('waiting'),
    text: 'Ready',
  })

  yield* ready(fixture, target, room, 31, 60_000)

  return fixture
})

const failedStartup = Effect.gen(function* () {
  const fixture = yield* unreadListener
  const { database, sql } = fixture
  const clock = yield* TestClock.testClockWith(Effect.succeed)
  const met = yield* Queue.unbounded<ThreadId>()
  const alerts = yield* Queue.unbounded<RoomId>()

  yield* sql`CREATE TRIGGER refuse_room_retry BEFORE UPDATE OF watch ON background_waits
    WHEN json_extract(NEW.watch, '$.outcome.result') = 'met'
    BEGIN SELECT RAISE(ABORT, 'try again'); END`

  const watches = yield* makeThreadWatches(
    database,
    () => Effect.never,
    host((id) => {
      Queue.offerUnsafe(met, id)
    }),
  )

  yield* watches.rooms.subscribe((id) => Queue.offerUnsafe(alerts, id))

  yield* watches.rooms.refresh

  yield* TestClock.withLive(
    pollUntil(
      Effect.sync(() => clock.stateUnsafe().sleeps),
      (sleeps) => sleeps.some(([at]) => at === 30_000),
    ),
  )

  return { ...fixture, watches, alerts, met }
})

test('a new room signal reaches the feed even while a startup recheck is failing', () =>
  timed(
    Effect.gen(function* () {
      const { room, watches, alerts, source, store } = yield* failedStartup

      yield* store.append(source, input)

      watches.rooms.released(room)

      expect(yield* Queue.poll(alerts)).toMatchObject({ value: room })
    }),
  ))

test('committed input retries a failed room immediately after the database recovers', () =>
  timed(
    Effect.gen(function* () {
      const { room, watches, met, sql, store, source, target } = yield* failedStartup

      yield* sql`DROP TRIGGER refuse_room_retry`

      watches.rooms.observe(source, yield* store.append(source, input))

      expect(yield* Queue.take(met)).toBe(target)

      expect(yield* store.backgroundWaits(target)).toMatchObject([
        { watch: { target: { room }, outcome: { result: 'met', finishedAt: 0 } } },
      ])
    }),
  ))

test('a check defect does not stop later signals from rechecking the room', () =>
  timed(
    Effect.gen(function* () {
      const { database, room, target, store } = yield* unreadListener
      const failed = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>()
      const met = yield* Queue.unbounded<ThreadId>()

      const fault: Statement.Transformer = (statement, _sql, fiber) =>
        statement.compile()[0].includes('WITH listeners AS MATERIALIZED') &&
        !Deferred.isDoneUnsafe(failed)
          ? Deferred.succeed(failed, fiber).pipe(Effect.andThen(Effect.die('recheck defect')))
          : Effect.succeed(statement)

      const watches = yield* makeThreadWatches(
        database,
        () => Effect.never,
        host((id) => {
          Queue.offerUnsafe(met, id)
        }),
      ).pipe(Effect.provideService(Statement.CurrentTransformer, fault))

      yield* watches.rooms.refresh

      const exit = yield* Fiber.await(yield* Deferred.await(failed))

      expect(exit._tag).toBe('Failure')

      watches.rooms.released(room)

      expect(yield* Queue.take(met)).toBe(target)

      expect(yield* store.backgroundWaits(target)).toMatchObject([
        { watch: { outcome: { result: 'met' } } },
      ])
    }),
  ))

test('a burst of room signals interrupts the backoff without spinning on a persistent failure', () =>
  timed(
    Effect.gen(function* () {
      const clock = yield* TestClock.testClockWith(Effect.succeed)
      const attempts = yield* Queue.unbounded<void>()

      const probe: Statement.Transformer = (statement) => {
        if (statement.compile()[0].includes('WITH listeners AS MATERIALIZED')) {
          Queue.offerUnsafe(attempts, undefined)
        }

        return Effect.succeed(statement)
      }

      const { watches, room } = yield* failedStartup.pipe(
        Effect.provideService(Statement.CurrentTransformer, probe),
      )

      yield* Queue.take(attempts)

      yield* TestClock.adjust(1000)

      for (let signal = 0; signal < 3; signal++) {
        watches.rooms.released(room)
      }

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => clock.stateUnsafe().sleeps),
          (sleeps) => sleeps.some(([at]) => at === 31_000),
        ),
      )

      expect(yield* Queue.clear(attempts)).toEqual([undefined])
    }),
  ))

test('a signal received during a check that defects is not lost at the handoff', () =>
  timed(
    Effect.gen(function* () {
      const { database, room, target } = yield* unreadListener
      const checking = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const met = yield* Queue.unbounded<ThreadId>()

      const fault: Statement.Transformer = (statement) =>
        statement.compile()[0].includes('WITH listeners AS MATERIALIZED') &&
        !Deferred.isDoneUnsafe(checking)
          ? Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
              Effect.andThen(Effect.die('recheck defect')),
            )
          : Effect.succeed(statement)

      const watches = yield* makeThreadWatches(
        database,
        () => Effect.never,
        host((id) => {
          Queue.offerUnsafe(met, id)
        }),
      ).pipe(Effect.provideService(Statement.CurrentTransformer, fault))

      yield* watches.rooms.refresh

      yield* Deferred.await(checking)

      watches.rooms.released(room)

      yield* Deferred.succeed(finish, undefined)

      expect(yield* Queue.take(met)).toBe(target)
    }),
  ))
