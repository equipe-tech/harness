import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost } from '@harness/agent-loop/room-posts'
import { roomBudget } from '@harness/agent-loop/room-wakes'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { Deferred, Effect, Schema } from 'effect'

import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { liveRooms, roomRunEnded, task } from './rooms.fixture.ts'
import { startedInput, tagged } from './scenario.test-utils.ts'
import { makeThreadWatches } from './thread-watches.ts'

const interrupted = Effect.gen(function* () {
  const room = yield* deliveryRoom
  const { sql, store, target, source } = room
  const runId = RunId.make('before-restart')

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

  yield* savePost(sql, { threadId: source, runId, post: RoomPostId.make('unread'), text: 'New' })

  expect((yield* roomBudget(sql, room.room)).used).toBe(0)

  yield* store.append(target, { _tag: 'RunEnded', runId, waits: [{ id: 123, runId }] })

  return room
})

test('restart repairs a post left unread at run end, but waits for collaboration to return', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* interrupted
      const { target, sql } = room

      yield* room.allow(false)

      const server = yield* liveRooms(room)

      yield* server.rooms.refresh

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

test('releasing the starter meets an unread post and exposes the outcome, not the post text', () =>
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

      yield* watches.rooms.refresh

      expect(watches.service.active(target)).toEqual([])

      expect(yield* watches.service.output(target, id)).toEqual({
        state: 'met',
        room: { posts: 1 },
      })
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
