import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { RoomAction } from '@harness/contracts/room'
import type { RoomId } from '@harness/contracts/room'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { savedWatches } from './background-waits.ts'
import { agent, inputId, roomScenario, roomTarget } from './room-posts.fixture.ts'
import { savePost, savePostOfUser, turnOffRoom, turnOnRoom } from './room-posts.ts'
import { readRoomPosts } from './room-reading.ts'
import { recheckRoom, roomBudget, roomListeners, setRoomBudget } from './room-wakes.ts'
import type { ThreadStore } from './thread-store.ts'

type Sql = SqlClient.SqlClient

const a = ThreadId.make('a')
const b = ThreadId.make('b')
const c = ThreadId.make('c')
const runId = RunId.make('listen')

const listen = (
  sql: Sql,
  threadId: ThreadId,
  room: RoomId,
  until: 'post' | 'mention' = 'mention',
  startedAt = 10,
  id = 7,
) =>
  savedWatches(sql).save({
    id,
    threadId,
    runId,
    name: 'Room: Build',
    watch: { target: { kind: 'room', room, until }, startedAt, deadline: 604_800_000 },
  })

const end = (store: ThreadStore['Service'], thread: ThreadId) =>
  store.append(thread, { _tag: 'RunEnded', runId })

const used = (sql: Sql, room: RoomId, count: number, thread: ThreadId = a) => sql`
  WITH RECURSIVE previous(id) AS (
    SELECT 100 UNION ALL SELECT id + 1 FROM previous WHERE id < ${99 + count}
  )
  INSERT INTO room_wakes (thread_id, id, room, author, sequence, woken_at)
    SELECT ${thread}, id, ${room}, 'a', id, 100 FROM previous
`

const user = {
  _tag: 'InputQueued',
  inputId: InputId.make('write'),
  text: 'Go',
  delivery: 'Interrupt',
  mentions: [],
  attachments: [],
} as const

test('only ready watches match unread posts, once and with the newest eligible author', () =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* listen(sql, b, room)

      yield* listen(sql, c, room, 'post')

      yield* end(store, c)

      const broadcast = yield* savePost(sql, agent('broadcast'))

      expect(broadcast.met).toEqual([c])
      expect(yield* roomListeners(sql, room)).toEqual(new Set())

      const post = yield* savePost(sql, agent('first', [b]))

      expect(post.listening.has(b)).toBe(false)
      expect(post.met).toEqual([])

      yield* savePost(sql, { ...agent('second', [b]), threadId: c })

      yield* end(store, b)

      expect((yield* recheckRoom(sql, room)).met).toEqual([b])
      expect((yield* recheckRoom(sql, room)).met).toEqual([])

      expect(yield* store.backgroundWaits(b)).toMatchObject([
        { watch: { outcome: { result: 'met', output: '', room: { posts: 2 } } } },
      ])

      expect(
        yield* sql`SELECT author, sequence FROM room_wakes WHERE thread_id = 'b'`.values,
      ).toEqual([[c, 3]])

      expect(yield* roomBudget(sql, room)).toEqual({ preset: 'interactive', limit: 32, used: 2 })
    }),
  ))

test.each([
  {
    name: 'failed',
    stop: {
      _tag: 'RunEnded',
      failure: { reason: 'ThreadStoreFailed', message: 'failed' },
    } as const,
  },
  { name: 'stopped', stop: { _tag: 'RunCancelled' } as const },
])('a $name deciding run leaves the last wake for the next listener', ({ stop }) =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* used(sql, room, 31)

      yield* listen(sql, b, room)

      yield* listen(sql, c, room, 'mention', 20)

      yield* end(store, b)

      yield* end(store, c)

      yield* store.append(b, { ...stop, runId: RunId.make('later') })

      const listeners = yield* roomListeners(sql, room)
      const receipt = yield* savePost(sql, agent('last', [b, c]))

      expect({ listeners, listening: receipt.listening, met: receipt.met }).toEqual({
        listeners: new Set([c]),
        listening: new Set([c]),
        met: [c],
      })
    }),
  ),
)

test('a delayed delivery of a user post does not reset the budget a second time', () =>
  roomScenario((sql, store, addressed) =>
    Effect.gen(function* () {
      const { room } = addressed

      yield* listen(sql, b, room)

      yield* end(store, b)

      yield* savePostOfUser(sql, addressed, inputId)

      yield* savePost(sql, agent('later', [b]))

      yield* TestClock.adjust('2 minutes')

      yield* store.append(c, { ...user, inputId: inputId(c) })

      expect((yield* roomBudget(sql, room)).used).toBe(1)
    }),
  ))

test('Send again resets the count and wakes the member still waiting for a paused post', () =>
  roomScenario((sql, store, addressed) =>
    Effect.gen(function* () {
      const { room } = addressed

      yield* savePostOfUser(sql, addressed, inputId)

      yield* sql`UPDATE room_deliveries SET state = 'Failed' WHERE thread_id = ${b}`

      yield* used(sql, room, 32)

      yield* listen(sql, c, room)

      yield* end(store, c)

      expect((yield* savePost(sql, agent('paused', [c]))).met).toEqual([])
      expect((yield* savePostOfUser(sql, addressed, inputId)).met).toEqual([])
      expect((yield* roomBudget(sql, room)).used).toBe(32)

      const sent = yield* savePostOfUser(sql, { ...addressed, resend: true }, inputId)

      expect(sent.met).toEqual([c])

      yield* savePostOfUser(sql, { ...addressed, resend: true }, inputId)

      expect((yield* roomBudget(sql, room)).used).toBe(1)
    }),
  ))

test('the last wake goes to the longest listener and a message releases posts saved in the pause', () =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* used(sql, room, 31)

      yield* listen(sql, b, room, 'post', 20)

      yield* listen(sql, c, room, 'post')

      yield* end(store, b)

      yield* end(store, c)

      expect(yield* savePost(sql, agent('last'))).toMatchObject({ met: [c], paused: true })
      expect(yield* savePost(sql, agent('after'))).toMatchObject({ met: [], paused: true })

      yield* store.append(a, { ...user, continuation: true })

      yield* store.append(a, { ...user, background: [{ id: 4, status: 'completed' }] })

      yield* store.append(a, {
        ...user,
        origin: { kind: 'Request', thread: b, request: inputId(b) },
      })

      expect((yield* roomBudget(sql, room)).used).toBe(32)

      yield* store.append(a, user)

      expect((yield* roomBudget(sql, room)).used).toBe(0)
      expect(yield* recheckRoom(sql, room)).toEqual({ met: [b], paused: false })
      expect((yield* roomBudget(sql, room)).used).toBe(1)

      yield* store.append(c, {
        _tag: 'QuestionAnswered',
        runId,
        inputId: inputId(c),
        toolCallId: ToolCallId.make('question'),
        text: 'Yes',
      })

      expect((yield* roomBudget(sql, room)).used).toBe(0)
    }),
  ))

test('a user broadcast resets the count, meets a post watch free and leaves a mention watch alone', () =>
  roomScenario((sql, store, addressed) =>
    Effect.gen(function* () {
      const { room } = addressed

      yield* used(sql, room, 32)

      yield* listen(sql, b, room, 'post')

      yield* listen(sql, c, room)

      yield* end(store, b)

      yield* end(store, c)

      yield* savePost(sql, agent('paused'))

      const broadcast = yield* savePostOfUser(sql, { ...addressed, mentions: [] }, inputId)

      expect(broadcast.met).toEqual([b])
      expect((yield* roomBudget(sql, room)).used).toBe(0)

      expect(yield* store.backgroundWaits(b)).toMatchObject([
        { watch: { outcome: { room: { posts: 2 } } } },
      ])

      expect(yield* roomListeners(sql, room)).toEqual(new Set([c]))
    }),
  ))

test('autonomous stops at 512 or its fixed deadline, and only a new preset extends it', () =>
  roomScenario((sql, store, addressed) =>
    Effect.gen(function* () {
      const { room } = addressed

      const action = {
        _tag: 'SetBudget',
        room,
        budget: { preset: 'autonomous', hours: 168 },
      } as const

      expect(
        Schema.is(RoomAction)({ ...action, budget: { preset: 'autonomous', hours: 169 } }),
      ).toBe(false)

      expect(Schema.is(RoomAction)({ ...action, budget: { preset: 'autonomous', hours: 0 } })).toBe(
        false,
      )

      yield* setRoomBudget(sql, roomTarget, action)

      yield* used(sql, room, 511)

      yield* listen(sql, b, room)

      yield* listen(sql, c, room, 'mention', 11)

      yield* end(store, b)

      yield* end(store, c)

      expect(yield* savePost(sql, agent('last', [b, c]))).toMatchObject({ met: [b], paused: true })

      expect(yield* roomBudget(sql, room)).toEqual({
        preset: 'autonomous',
        limit: 512,
        used: 512,
        deadline: 604_800_100,
      })

      yield* setRoomBudget(sql, roomTarget, {
        ...action,
        budget: { preset: 'autonomous', hours: 1 },
      })

      expect((yield* roomBudget(sql, room)).used).toBe(1)

      yield* savedWatches(sql).cancel(c, 7)

      yield* listen(sql, c, room)

      yield* end(store, c)

      yield* TestClock.adjust('1 hour')

      yield* store.append(a, user)

      expect(yield* roomBudget(sql, room)).toMatchObject({ used: 0, deadline: 3_600_100 })

      expect(yield* savePost(sql, agent('after deadline', [c]))).toMatchObject({
        met: [],
        paused: true,
      })

      expect(
        yield* setRoomBudget(sql, roomTarget, { ...action, budget: { preset: 'interactive' } }),
      ).toEqual({ met: [c], paused: false })

      yield* turnOffRoom(sql, addressed, 2)

      yield* turnOnRoom(sql, roomTarget)

      expect(yield* Effect.flip(setRoomBudget(sql, roomTarget, action))).toMatchObject({
        reason: 'Changed',
      })

      expect(yield* sql`SELECT * FROM room_budgets`).toEqual([])
      expect(yield* sql`SELECT * FROM room_wakes`).toEqual([])
    }),
  ))

test('the twentieth wake survives user input for the pair limit, and a blocked post stays blocked after pruning', () =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* used(sql, room, 19, b)

      yield* listen(sql, b, room)

      yield* end(store, b)

      expect((yield* savePost(sql, agent('twenty', [b]))).met).toEqual([b])

      yield* store.append(b, {
        ...user,
        continuation: true,
        background: [{ id: 7, status: 'completed' }],
      })

      yield* store.append(b, { _tag: 'InputAccepted', runId, inputId: user.inputId })

      yield* readRoomPosts(store, b, runId)

      expect((yield* roomBudget(sql, room)).used).toBe(20)

      yield* store.append(a, user)

      yield* listen(sql, b, room, 'mention', 100, 8)

      yield* end(store, b)

      const blocked = yield* savePost(sql, agent('blocked', [b]))

      expect(blocked.met).toEqual([])
      expect(blocked.listening.has(b)).toBe(false)
      expect((yield* savePost(sql, agent('blocked', [b]))).listening.has(b)).toBe(false)
      expect(yield* store.unreadRoomPosts(b)).toMatchObject({ posts: [{ text: 'blocked' }] })

      yield* TestClock.adjust('5 minutes')

      yield* store.append(a, user)

      expect(yield* sql`SELECT * FROM room_wakes`).toEqual([])
      expect((yield* recheckRoom(sql, room)).met).toEqual([])
      expect((yield* savePost(sql, agent('new', [b]))).met).toEqual([b])
    }),
  ))

test('reading before queueing takes a wake back and cancellation refunds a later wake', () =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* listen(sql, b, room)

      yield* end(store, b)

      yield* savePost(sql, agent('first', [b]))

      expect((yield* roomBudget(sql, room)).used).toBe(1)

      yield* readRoomPosts(store, b, RunId.make('other'))

      expect(yield* sql`SELECT * FROM room_wakes`).toEqual([])
      expect(yield* roomListeners(sql, room)).toEqual(new Set([b]))

      expect(yield* store.appendBatch(b, [user], undefined, { threadId: b, roomWatch: 7 })).toEqual(
        [],
      )

      expect((yield* recheckRoom(sql, room)).met).toEqual([])
      expect((yield* savePost(sql, agent('later', [b]))).met).toEqual([b])

      yield* savedWatches(sql).cancel(b, 7)

      expect(yield* sql`SELECT * FROM room_wakes`).toEqual([])
      expect(yield* store.backgroundWaits(b)).toEqual([])
    }),
  ))

test('collaboration and removed projects hold posts back and leaving cancels even a met watch', () =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* listen(sql, b, room)

      yield* savePost(sql, agent('waiting', [b]))

      yield* sql`INSERT INTO workspace_settings VALUES ('coordination', 'false')`

      yield* end(store, b)

      expect((yield* recheckRoom(sql, room)).met).toEqual([])

      yield* sql`DELETE FROM workspace_settings`

      yield* sql`INSERT INTO projects(path, removed_at) VALUES ('/project', 1)`

      expect((yield* recheckRoom(sql, room)).met).toEqual([])

      yield* sql`DELETE FROM projects`

      expect((yield* recheckRoom(sql, room)).met).toEqual([b])

      yield* sql`UPDATE threads SET thread_group = NULL WHERE id = 'b'`

      expect(yield* store.backgroundWaits(b)).toEqual([])
      expect((yield* roomBudget(sql, room)).used).toBe(0)

      expect(yield* store.appendBatch(b, [user], undefined, { threadId: b, roomWatch: 7 })).toEqual(
        [],
      )
    }),
  ))

test('a removed project refunds a met wake atomically without blocking timeout follow-ups', () =>
  roomScenario((sql, store, { room }) =>
    Effect.gen(function* () {
      yield* listen(sql, b, room)

      yield* end(store, b)

      expect((yield* savePost(sql, agent('first', [b]))).met).toEqual([b])
      expect((yield* roomBudget(sql, room)).used).toBe(1)

      yield* sql`INSERT INTO projects(path, removed_at) VALUES ('/project', 1)`

      const guard = { threadId: b, roomWatch: 7 }

      const follow = {
        ...user,
        continuation: true,
        background: [{ id: 7, status: 'completed' }],
      } as const

      expect(yield* store.appendBatch(b, [follow], undefined, guard)).toEqual([])
      expect((yield* store.read(b)).map(({ _tag }) => _tag)).toEqual(['RunEnded'])
      expect((yield* roomBudget(sql, room)).used).toBe(0)

      expect(yield* store.backgroundWaits(b)).toMatchObject([
        { inputId: null, watch: { deadline: 604_800_000 } },
      ])

      expect((yield* store.backgroundWaits(b))[0]?.watch).not.toHaveProperty('outcome')

      yield* savedWatches(sql).settle(b, 7, {
        result: 'timedOut',
        output: '',
        finishedAt: 604_800_000,
        room: { posts: 0 },
      })

      expect(
        yield* store.appendBatch(
          b,
          [{ ...follow, background: [{ id: 7, status: 'error' }] }],
          undefined,
          guard,
        ),
      ).toMatchObject([{ _tag: 'InputQueued', inputId: user.inputId }])
    }),
  ))
