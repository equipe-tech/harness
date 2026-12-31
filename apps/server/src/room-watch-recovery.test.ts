import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost, turnOffRoom } from '@harness/agent-loop/room-posts'
import { recheckRoom, roomBudget } from '@harness/agent-loop/room-wakes'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { Deferred, Effect, Schema, Stream } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { continuableWaits } from './continuable-waits.ts'
import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { liveRooms, roomRunEnded, task } from './rooms.fixture.ts'
import { pollUntil, startedInput, tagged } from './scenario.test-utils.ts'
import { makeThreadWatches } from './thread-watches.ts'

const beforeRestart = (paired: boolean) =>
  Effect.gen(function* () {
    const room = yield* deliveryRoom
    const { sql, store, target, source } = room
    const runId = RunId.make('before-restart')
    const waits = [{ id: 123, runId }, ...(paired ? [{ id: 124, runId }] : [])] as const

    yield* store.appendBatch(target, startedInput(InputId.make('task'), runId))

    yield* savedWatches(sql).save({
      threadId: target,
      id: 123,
      runId,
      name: 'Room: Build',
      watch: {
        target: { kind: 'room', room: room.room, until: 'post' },
        startedAt: 0,
        deadline: 600_000,
      },
    })

    if (paired) {
      yield* savedWatches(sql).save({
        threadId: target,
        id: 124,
        runId,
        name: 'Deploy',
        watch: {
          target: { kind: 'check', command: 'true', interval: 10 },
          startedAt: 0,
          deadline: 600_000,
          outcome: { result: 'met', output: 'ready', exitCode: 0, finishedAt: 5 },
        },
      })
    }

    yield* savePost(sql, { threadId: source, runId, post: RoomPostId.make('unread'), text: 'New' })

    expect((yield* roomBudget(sql, room.room)).used).toBe(0)

    yield* store.append(target, { _tag: 'RunEnded', runId, waits })

    return room
  })

const interrupted = beforeRestart(false)

const paired = Effect.gen(function* () {
  const room = yield* beforeRestart(true)

  expect((yield* recheckRoom(room.sql, room.room)).met).toEqual([room.target])

  return room
})

const holdDecision = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>()
  const resume = yield* Deferred.make<void>()

  const hold: Statement.Transformer = (statement) =>
    statement.compile()[0].includes('SELECT succeeded AS answer')
      ? Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as(statement),
        )
      : Effect.succeed(statement)

  return {
    hold: Effect.provideService(Statement.CurrentTransformer, hold),
    reading: Deferred.await(reached),
    resume: Deferred.succeed(resume, undefined),
  }
})

test('a room watch joins a check in one accepted follow-up', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* paired
      const { target } = room
      const server = yield* liveRooms(room)
      const history = yield* roomRunEnded(server, target, 2)

      expect(tagged(history, 'InputAccepted')).toHaveLength(2)

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        background: [
          { id: 123, watch: { room: { posts: 1 } } },
          { id: 124, exitCode: 0 },
        ],
      })

      expect(yield* server.store.backgroundWaits(target)).toEqual([])
    }),
  ))

test('closing a room after reading the waits retries the append with just the remaining check', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* paired
      const { target } = room
      const barrier = yield* holdDecision
      const server = yield* liveRooms(room).pipe(barrier.hold)

      yield* barrier.reading

      yield* turnOffRoom(room.sql, room, 1).pipe(Effect.ensuring(barrier.resume))

      const history = yield* roomRunEnded(server, target, 2)

      expect(tagged(history, 'CommandSessionClosed').map(({ sessionId }) => sessionId)).toEqual([
        124,
      ])

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        background: [{ id: 124, exitCode: 0 }],
      })

      expect(yield* server.store.backgroundWaits(target)).toEqual([])
    }),
  ))

test('restart repairs a post left unread at run end, but waits for collaboration to return', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* interrupted
      const { target, sql } = room

      yield* room.allow(false)

      const server = yield* liveRooms(room)

      yield* server.execution.watches?.rooms.refresh ?? Effect.void

      expect(server.execution.watches?.list(target)).toMatchObject([{ id: 123 }])
      expect((yield* roomBudget(sql, room.room)).used).toBe(0)

      yield* room.allow(true)

      yield* server.rooms.refresh

      const history = yield* roomRunEnded(server, target, 2)

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        background: [{ id: 123, watch: { result: 'met' } }],
      })

      expect((yield* roomBudget(sql, room.room)).used).toBe(1)
    }),
  ))

test('a failed room recheck leaves the feed live and retries without another change', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* interrupted
      const { target, sql } = room
      const clock = yield* TestClock.testClockWith(Effect.succeed)

      yield* room.allow(false)

      const server = yield* liveRooms(room)

      const pull = yield* Stream.toPull(server.rooms.watch(room))

      expect(yield* pull).toMatchObject([{ _tag: 'Opened', settings: { collaboration: false } }])

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => server.execution.watches?.list(target)),
          (rows) => rows?.length === 1,
        ),
      )

      yield* server.catalog.removeProject(room.project, 1)

      yield* server.rooms.refresh

      yield* server.execution.watches?.rooms.refresh ?? Effect.void

      yield* TestClock.adjust(100)

      expect(yield* pull).toEqual([{ _tag: 'Off' }])
      expect(server.rooms.summaries).toEqual([])

      yield* server.catalog.addProject(room.project)

      yield* sql`CREATE TRIGGER refuse_wake BEFORE UPDATE OF watch ON background_waits
        BEGIN SELECT RAISE(ABORT, 'retry later'); END`

      yield* room.allow(true)

      yield* server.rooms.refresh

      expect(server.rooms.summaries).toEqual([{ project: room.project, group: room.group }])

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => clock.stateUnsafe().sleeps),
          (sleeps) => sleeps.some(([at]) => at === 30_100),
        ),
      )

      yield* TestClock.adjust(100)

      expect(yield* pull).toMatchObject([{ _tag: 'Opened', settings: { collaboration: true } }])
      expect((yield* roomBudget(sql, room.room)).used).toBe(0)

      yield* sql`DROP TRIGGER refuse_wake`

      yield* TestClock.adjust('30 seconds')

      const history = yield* roomRunEnded(server, target, 2)

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        background: [{ id: 123, watch: { result: 'met' } }],
      })
    }),
  ))

test('startup alone meets an unread post saved during the run that started listening', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* interrupted
      const server = yield* liveRooms(room)
      const history = yield* roomRunEnded(server, room.target, 2)

      expect(tagged(history, 'RoomPostsRead')).toMatchObject([{ posts: [{ text: 'New' }] }])
      expect(tagged(history, 'InputAccepted')).toHaveLength(2)
    }),
  ))

test('releasing the starter meets the watch, keeps the machine awake and reports only the count', () =>
  timed(
    Effect.gen(function* () {
      const { database, sql, source, target, project, store } = yield* deliveryRoom
      const runId = RunId.make('starter')
      const settled = yield* Deferred.make<ThreadId>()

      const watches = yield* makeThreadWatches(database, () => Effect.never, {
        settled: (id) => Deferred.doneUnsafe(settled, Effect.succeed(id)),
        changed: () => undefined,
        verify: () => Effect.void,
      })

      const { id } = yield* watches.service.start(
        { action: 'start', kind: 'room', until: 'post', timeout: 60 },
        {
          threadId: target,
          runId,
          workingDirectory: project,
          toolCallId: ToolCallId.make('start'),
        },
      )

      yield* savePost(sql, {
        threadId: source,
        runId,
        post: RoomPostId.make('post'),
        text: 'secret',
      })

      expect(yield* store.backgroundWaits(target)).toMatchObject([{ ready: false }])
      expect(yield* Deferred.isDone(settled)).toBe(false)

      yield* store.append(target, { _tag: 'RunEnded', runId })

      watches.released(target)

      expect(yield* Deferred.await(settled)).toBe(target)

      expect(yield* continuableWaits(database)).toBe(true)

      yield* watches.rooms.refresh

      expect(watches.service.active(target)).toEqual([])

      expect(yield* watches.service.output(target, id)).toEqual({
        state: 'met',
        room: { posts: 1 },
      })
    }),
  ))

const lastWake = Effect.gen(function* () {
  const room = yield* interrupted
  const { source, target, sql, store } = room
  const runId = RunId.make('next')

  yield* store.appendBatch(source, startedInput(InputId.make('start'), runId))

  yield* savedWatches(sql).save({
    threadId: source,
    id: 125,
    runId,
    name: 'Room: Build',
    watch: {
      target: { kind: 'room', room: room.room, until: 'post' },
      startedAt: 0,
      deadline: 600_000,
    },
  })

  yield* store.append(source, { _tag: 'RunEnded', runId, waits: [{ id: 125, runId }] })

  expect((yield* recheckRoom(sql, room.room)).met).toEqual([target])

  yield* sql`
    WITH RECURSIVE previous(id) AS (
      SELECT 1 UNION ALL SELECT id + 1 FROM previous WHERE id < 31
    )
    INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
    SELECT ${target}, id, ${room.room}, ${source}, id, 0 FROM previous
  `

  const receipt = yield* savePost(sql, {
    threadId: target,
    runId,
    post: RoomPostId.make('held'),
    text: 'Held',
  })

  expect(receipt).toMatchObject({ met: [], paused: true })

  return room
})

test('cancelling a met watch spends the refund on the next unread post', () =>
  timed(
    Effect.gen(function* () {
      const { source, target, store, database } = yield* lastWake
      const changed = yield* Deferred.make<void>()

      const watches = yield* makeThreadWatches(database, () => Effect.never, {
        changed: () => undefined,
        settled: () => undefined,
        verify: () => Effect.void,
      })

      yield* watches.rooms.subscribe(() => Deferred.doneUnsafe(changed, Effect.void))

      expect(yield* watches.cancel(target, 123, 0)).toBe(true)

      yield* Deferred.await(changed)

      expect(yield* store.backgroundWaits(source)).toMatchObject([
        { id: 125, watch: { outcome: { result: 'met' } } },
      ])
    }),
  ))

test('a later failed deciding run refunds its met wake and continues the next listener', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* lastWake
      const { target, source, store } = room

      yield* store.append(target, {
        _tag: 'RunEnded',
        runId: RunId.make('failed'),
        failure: { reason: 'ThreadStoreFailed', message: 'failed' },
      })

      const barrier = yield* holdDecision
      const server = yield* liveRooms(room).pipe(barrier.hold)

      yield* barrier.reading

      yield* server.execution.watches?.rooms.refresh ?? Effect.void

      const changed = yield* Deferred.make<void>()

      yield* (
        server.execution.watches?.rooms.subscribe(() =>
          Deferred.doneUnsafe(changed, Effect.void),
        ) ?? Effect.void
      )

      yield* barrier.resume

      yield* Deferred.await(changed)

      expect(yield* store.backgroundWaits(target)).toEqual([])
      expect(tagged(yield* store.read(target), 'InputQueued')).toHaveLength(1)
      expect((yield* roomBudget(room.sql, room.room)).used).toBe(32)

      const history = yield* roomRunEnded(server, source, 2)

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({ background: [{ id: 125 }] })
    }),
  ))

test('writing to another member releases mentions that the agent saved during a pause', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* interrupted
      const { source, sql, target } = room

      yield* sql`
        WITH RECURSIVE previous(id) AS (
          SELECT 1 UNION ALL SELECT id + 1 FROM previous WHERE id < 32
        )
        INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
        SELECT ${source}, id, ${room.room}, ${target}, id, 0 FROM previous
      `

      const server = yield* liveRooms(room)

      yield* server.rooms.refresh

      const receipt = yield* server.rooms.agent(
        { threadId: source, runId: RunId.make('share'), toolCallId: ToolCallId.make('post') },
        'post_room',
        { text: 'Again', mention: [target] },
      )

      expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(receipt)).toMatchObject({
        mentioned: [{ thread: target, listening: true }],
        paused: true,
      })

      yield* server.execution.submit(task(source))

      const history = yield* roomRunEnded(server, target, 2)

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        background: [{ watch: { room: { posts: 2 } } }],
      })

      expect((yield* roomBudget(sql, room.room)).used).toBe(1)
    }),
  ))

test('disabling collaboration after reading waits refunds the wake but completes the check', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* paired
      const { target, store, sql } = room
      const barrier = yield* holdDecision
      const server = yield* liveRooms(room).pipe(barrier.hold)

      yield* barrier.reading

      yield* room.allow(false).pipe(Effect.ensuring(barrier.resume))

      const history = yield* roomRunEnded(server, target, 2)

      expect(tagged(history, 'InputQueued')[1]).toMatchObject({
        background: [{ id: 124, exitCode: 0 }],
      })

      expect(tagged(history, 'CommandSessionClosed').map(({ sessionId }) => sessionId)).toEqual([
        124,
      ])

      expect(yield* store.backgroundWaits(target)).toEqual([
        {
          id: 123,
          runId: RunId.make('before-restart'),
          inputId: null,
          name: 'Room: Build',
          ready: true,
          watch: {
            target: { kind: 'room', room: room.room, until: 'post' },
            startedAt: 0,
            deadline: 600_000,
          },
        },
      ])

      expect((yield* roomBudget(sql, room.room)).used).toBe(0)

      yield* room.allow(true)

      yield* server.rooms.refresh

      const after = yield* roomRunEnded(server, target, 3)

      expect(tagged(after, 'InputQueued')[2]).toMatchObject({
        background: [{ id: 123, watch: { result: 'met', room: { posts: 1 } } }],
      })
    }),
  ))
