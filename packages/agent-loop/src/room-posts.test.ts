import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { PostToRoom } from '@harness/contracts/room'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'

import { finishRoomDelivery, pendingRoomDeliveries, roomDeliveryMember } from './room-deliveries.ts'
import {
  agent,
  head,
  inputId,
  mark,
  roomScenario as scenario,
  roomTarget as target,
  unread,
} from './room-posts.fixture.ts'
import {
  agentRoom,
  roomInfo,
  roomPage,
  roomPost,
  roomSummaries,
  savePost,
  savePostOfUser,
  turnOffRoom,
  turnOnRoom,
} from './room-posts.ts'
import { roomsReady } from './room-schema.ts'
import { hasUnreadRoomPosts } from './unread-room-posts.ts'

const a = ThreadId.make('a')
const b = ThreadId.make('b')
const c = ThreadId.make('c')
const runId = RunId.make('run')

test('broadcasts exclude the author and addressed posts reach only distinct mentions', () =>
  scenario((sql, store, addressed) =>
    Effect.gen(function* () {
      const first = yield* savePost(sql, agent('first'))

      expect(first.receivers.toSorted()).toEqual([b, c])

      expect(yield* unread(sql)).toEqual([
        ['b', 1, 0],
        ['c', 1, 0],
      ])

      const second = yield* savePost(sql, agent('second', [c, c]))

      expect(second).toMatchObject({ receivers: ['c'], post: { mentions: ['c'] } })

      expect(yield* unread(sql)).toEqual([
        ['b', 1, 0],
        ['c', 1, 0],
        ['c', 2, 1],
      ])

      expect(yield* store.read(c)).toEqual([])

      const user = yield* savePostOfUser(sql, { ...addressed, text: 'all', mentions: [] }, inputId)

      expect(user.receivers.toSorted()).toEqual([a, b, c])
      expect(user.recipients).toEqual([])

      expect((yield* store.unreadRoomPosts(c))?.posts).toEqual([
        { sequence: 1, author: a, text: 'first', postedAt: 100 },
        { sequence: 2, author: a, text: 'second', postedAt: 100, mentioned: true },
        { sequence: 3, author: null, text: 'all', postedAt: 100 },
      ])

      const log = yield* agentRoom(sql, b)

      expect(yield* roomPage(sql, log, { limit: 2 })).toMatchObject({
        total: 3,
        hasOlder: true,
        posts: [
          { sequence: 2, author: { _tag: 'Thread', thread: 'a' } },
          { sequence: 3, author: { _tag: 'User' } },
        ],
      })

      expect(yield* roomPage(sql, log, { limit: 2, before: 2 })).toMatchObject({
        total: 3,
        hasOlder: false,
        posts: [{ sequence: 1 }],
      })
    }),
  ))

test('leaving, archiving or deleting a thread clears only its unread posts', () =>
  scenario((sql) =>
    Effect.gen(function* () {
      yield* savePost(sql, agent('before leaving'))

      yield* sql`UPDATE threads SET thread_group = NULL WHERE id = 'c'`

      yield* sql`UPDATE threads SET thread_group = '{"id":"group"}' WHERE id = 'c'`

      expect(yield* hasUnreadRoomPosts(sql, c)).toBe(false)

      yield* savePost(sql, agent('before archiving'))

      yield* sql`UPDATE threads SET archived_at = 1 WHERE id = 'c'`

      yield* sql`UPDATE threads SET archived_at = NULL WHERE id = 'c'`

      yield* savePost(sql, agent('after returning'))

      expect(yield* unread(sql)).toEqual([
        ['b', 1, 0],
        ['b', 2, 0],
        ['b', 3, 0],
        ['c', 3, 0],
      ])

      yield* sql`DELETE FROM threads WHERE id = 'b'`

      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 3 })
      expect(yield* unread(sql)).toEqual([['c', 3, 0]])
    }),
  ))

test('refusals leave all 32 posts available to the run and only the newest 16 enter a read', () =>
  scenario((sql, store) =>
    Effect.gen(function* () {
      const many = Array.from({ length: 9 }, (_, index) => ThreadId.make('t' + index))

      expect(yield* Effect.flip(savePost(sql, agent('many', many)))).toMatchObject({
        reason: 'TooManyMentions',
      })

      expect(yield* Effect.flip(savePost(sql, agent('self', [a])))).toMatchObject({
        reason: 'Self',
      })

      expect(
        yield* Effect.flip(savePost(sql, agent('others', [b, ThreadId.make('x')]))),
      ).toMatchObject({
        reason: 'NotMember',
        threads: ['x'],
      })

      expect(
        yield* Effect.flip(savePost(sql, { ...agent('long'), text: '"'.repeat(1001) })),
      ).toMatchObject({ reason: 'TooLong' })

      yield* sql`INSERT INTO projects (path, removed_at) VALUES ('/project', 1)`

      expect(yield* Effect.flip(savePost(sql, agent('removed')))).toMatchObject({
        reason: 'Refused',
      })

      expect(yield* unread(sql)).toEqual([])
      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 0 })

      yield* sql`UPDATE projects SET removed_at = NULL`

      for (let index = 1; index <= 32; index++) {
        yield* savePost(sql, agent(String(index)))
      }

      expect(yield* Effect.flip(savePost(sql, agent('more')))).toMatchObject({ reason: 'RunLimit' })
      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 32 })

      const read = yield* store.unreadRoomPosts(b)

      expect(read).toMatchObject({ unread: 32, through: 32 })

      expect(read?.posts.map(({ sequence }) => sequence)).toEqual([
        17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32,
      ])
    }),
  ))

test('the saved ID wins even after the author leaves and collaboration is disabled', () =>
  scenario((sql) =>
    Effect.gen(function* () {
      const post = agent('saved', [b])

      yield* savePost(sql, post)

      yield* sql`UPDATE threads SET thread_group = NULL WHERE id = 'a'`

      expect(yield* Effect.flip(savePost(sql, agent('another')))).toMatchObject({ reason: 'Off' })
      expect(yield* savePost(sql, post)).toMatchObject({ repeated: true, post: { sequence: 1 } })

      yield* sql`INSERT INTO workspace_settings VALUES ('coordination', 'false')`

      expect(yield* savePost(sql, { ...post, text: 'different', mention: [a] })).toMatchObject({
        repeated: true,
        receivers: [],
        post: { text: 'saved', sequence: 1, mentions: ['b'] },
      })

      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 1 })
      expect(yield* unread(sql)).toEqual([['b', 1, 1]])
    }),
  ))

test.each([
  { action: 'resend without a saved post', resend: true },
  { action: 'late send to a replaced room', resend: false },
])('$action saves nothing', ({ resend }) =>
  scenario((sql, _store, addressed) =>
    Effect.gen(function* () {
      yield* turnOffRoom(sql, addressed, 0)

      const { room } = yield* turnOnRoom(sql, target)
      const request = resend ? { ...addressed, room, resend } : addressed
      const result = yield* Effect.result(savePostOfUser(sql, request, inputId))

      expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'Changed' } })
      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 0 })
      expect(yield* pendingRoomDeliveries(sql)).toEqual([])
      expect(yield* unread(sql)).toEqual([])
    }),
  ),
)

test('a user retry reports saved deliveries and only resend restarts a failed delivery', () =>
  scenario((sql, _store, addressed) =>
    Effect.gen(function* () {
      const saved = yield* savePostOfUser(sql, addressed, inputId)
      const first = yield* head(sql, b)
      const second = yield* head(sql, c)

      expect(saved).toMatchObject({
        receivers: [],
        recipients: ['b', 'c'],
        post: { mentions: ['b', 'c'] },
      })

      expect(first).toMatchObject({
        inputId: 'room:b',
        text: '@b @c @b',
        requestedAt: 100,
      })

      expect(yield* roomDeliveryMember(sql, first)).toBe(true)
      expect(yield* unread(sql)).toEqual([])
      expect(yield* pendingRoomDeliveries(sql)).toEqual([b, c])

      yield* finishRoomDelivery(sql, first, { state: 'Sent' })

      expect((yield* savePostOfUser(sql, addressed, inputId)).recipients).toEqual([c])

      yield* finishRoomDelivery(sql, second, { state: 'Failed', reason: 'Stopped' })

      yield* TestClock.setTime(200)

      expect((yield* savePostOfUser(sql, addressed, inputId)).recipients).toEqual([])

      yield* sql`INSERT INTO workspace_settings VALUES ('coordination', 'false')`

      expect(yield* savePostOfUser(sql, addressed, inputId)).toMatchObject({
        repeated: true,
        recipients: [],
        post: {
          sequence: 1,
          at: 100,
          deliveries: [
            { thread: 'b', state: 'Sent' },
            { thread: 'c', state: 'Failed', reason: 'Stopped' },
          ],
        },
      })

      expect(yield* pendingRoomDeliveries(sql)).toEqual([])

      const again = () =>
        savePostOfUser(sql, { ...addressed, resend: true }, () => InputId.make('new'))

      expect(yield* Effect.flip(again())).toMatchObject({ reason: 'CollaborationOff' })

      yield* sql`DELETE FROM workspace_settings`

      expect((yield* again()).post.deliveries).toEqual([
        { thread: b, state: 'Sent' },
        { thread: c, state: 'Sending' },
      ])

      expect(yield* finishRoomDelivery(sql, second, { state: 'Sent' })).toBe(false)
      expect(yield* head(sql, c)).toMatchObject({ inputId: 'room:c', requestedAt: 200 })
      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 1 })
    }),
  ))

test('resend leaves withdrawn, absent and pending recipients alone and queues retries last', () =>
  scenario((sql, _store, addressed) =>
    Effect.gen(function* () {
      const post = {
        ...addressed,
        text: '@a @b @c',
        mentions: [mark(a, 0), mark(b, 3), mark(c, 6)],
      }

      yield* savePostOfUser(sql, post, inputId)

      yield* finishRoomDelivery(sql, yield* head(sql, a), { state: 'Failed', reason: 'Withdrawn' })

      yield* finishRoomDelivery(sql, yield* head(sql, b), { state: 'Question' })

      const left = yield* head(sql, c)

      yield* sql`UPDATE threads SET archived_at = 1 WHERE id = 'c'`

      expect(yield* roomDeliveryMember(sql, left)).toBe(false)

      yield* finishRoomDelivery(sql, left, { state: 'Left' })

      yield* TestClock.setTime(150)

      yield* savePostOfUser(
        sql,
        { ...post, post: RoomPostId.make('later'), text: '@b', mentions: [mark(b, 0)] },
        () => InputId.make('later:b'),
      )

      yield* TestClock.setTime(200)

      const again = () => savePostOfUser(sql, { ...post, resend: true }, inputId)

      expect((yield* again()).recipients).toEqual([b])
      expect((yield* head(sql, b)).post).toBe(RoomPostId.make('later'))

      yield* finishRoomDelivery(sql, yield* head(sql, b), { state: 'Sent' })

      yield* sql`UPDATE threads SET archived_at = NULL WHERE id = 'c'`

      yield* TestClock.setTime(300)

      expect((yield* again()).recipients).toEqual([b, c])
      expect((yield* head(sql, b)).requestedAt).toBe(200)
      expect((yield* head(sql, c)).requestedAt).toBe(300)

      yield* sql`INSERT INTO projects (path, removed_at) VALUES ('/project', 1)`

      expect(yield* roomDeliveryMember(sql, yield* head(sql, c))).toBe(false)
    }),
  ))

test('a user post rejects invalid marks, and a saved ID cannot name a different request', () =>
  scenario((sql, _store, addressed) =>
    Effect.gen(function* () {
      const rejected = (request: Partial<PostToRoom>) =>
        Effect.flip(savePostOfUser(sql, { ...addressed, ...request }, inputId))

      expect(
        yield* rejected({
          mentions: [{ start: 0, end: 2, target: { _tag: 'Group', group: 'group' } }],
        }),
      ).toMatchObject({ reason: 'InvalidInput' })

      expect(yield* rejected({ mentions: [mark(b, 30)] })).toMatchObject({ reason: 'InvalidInput' })

      expect(yield* rejected({ mentions: [mark(ThreadId.make('x'), 0)] })).toMatchObject({
        reason: 'NotMember',
        threads: ['x'],
      })

      expect(yield* rejected({ text: '\n'.repeat(1001) })).toMatchObject({ reason: 'TooLong' })

      yield* savePostOfUser(sql, addressed, inputId)

      expect(yield* rejected({ text: '@b @c @b!' })).toMatchObject({ reason: 'InvalidInput' })
      expect(yield* rejected({ mentions: [mark(c, 0)] })).toMatchObject({ reason: 'InvalidInput' })
      expect(yield* rejected({ group: 'other' })).toMatchObject({ reason: 'InvalidInput' })
      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 1 })
    }),
  ))

test('a failed receiver or delivery insert rolls back the entire post', () =>
  scenario((sql, _store, addressed) =>
    Effect.gen(function* () {
      yield* sql`CREATE TRIGGER refuse_receiver BEFORE INSERT ON room_unread
      BEGIN SELECT RAISE(ABORT, 'receiver rejected'); END`

      yield* sql`CREATE TRIGGER refuse_delivery BEFORE INSERT ON room_deliveries
      BEGIN SELECT RAISE(ABORT, 'delivery rejected'); END`

      expect(yield* Effect.flip(savePost(sql, agent('agent')))).toMatchObject({ _tag: 'SqlError' })

      expect(yield* Effect.flip(savePostOfUser(sql, addressed, inputId))).toMatchObject({
        _tag: 'SqlError',
      })

      expect(yield* roomInfo(sql, target)).toMatchObject({ total: 0 })
      expect(yield* pendingRoomDeliveries(sql)).toEqual([])
      expect(yield* unread(sql)).toEqual([])
    }),
  ))

test('a moved group keeps its log but an archived coordinator still blocks a split', () =>
  scenario((sql) =>
    Effect.gen(function* () {
      const moved = { project: '/next', group: 'group' }

      yield* savePost(sql, agent('kept'))

      expect(yield* Effect.flip(turnOnRoom(sql, moved))).toMatchObject({ reason: 'NotMember' })

      yield* sql`UPDATE threads SET project = '/next' WHERE id IN ('a', 'b')`

      yield* sql`UPDATE threads SET archived_at = 1 WHERE id = 'c'`

      expect(yield* Effect.flip(turnOnRoom(sql, moved))).toMatchObject({ reason: 'Split' })
      expect(yield* roomSummaries(sql)).toEqual([])

      yield* sql`UPDATE threads SET project = '/next' WHERE id = 'c'`

      expect((yield* turnOnRoom(sql, moved)).changed).toBe(true)
      expect((yield* turnOnRoom(sql, moved)).changed).toBe(false)
      expect(yield* roomSummaries(sql)).toEqual([{ project: '/next', group: 'group' }])

      expect(yield* roomPage(sql, yield* agentRoom(sql, a), { limit: 10 })).toMatchObject({
        total: 1,
        posts: [{ sequence: 1, text: 'kept' }],
      })
    }),
  ))

test('a later schema still supports guarded reads and closing only the confirmed log', () =>
  scenario((sql, store, addressed) =>
    Effect.gen(function* () {
      yield* turnOffRoom(sql, addressed, 0)

      yield* sql`ALTER TABLE rooms ADD COLUMN revision INTEGER NOT NULL DEFAULT 1`

      yield* sql`ALTER TABLE room_posts ADD COLUMN later TEXT NOT NULL DEFAULT ''`

      yield* sql`ALTER TABLE room_unread ADD COLUMN wakes INTEGER NOT NULL DEFAULT 1`

      yield* sql`CREATE TRIGGER room_unknown AFTER INSERT ON rooms BEGIN SELECT 1; END`

      expect(yield* roomsReady(sql)).toBe(true)

      const { room } = yield* turnOnRoom(sql, target)
      const current = { ...target, room }

      const { post } = yield* savePost(sql, agent('compatible'))

      expect(yield* Effect.flip(turnOffRoom(sql, current, 0))).toMatchObject({ reason: 'Changed' })
      expect(yield* store.unreadRoomPosts(b)).toMatchObject({ through: 1, unread: 1 })

      const append = store.appendBatch(
        b,
        [
          {
            _tag: 'RoomPostsRead',
            runId,
            room,
            through: 1,
            older: 0,
            posts: [{ sequence: 1, text: 'compatible', postedAt: 100, author: a }],
          },
        ],
        undefined,
        { room: { thread: b, room, through: 1, unread: 1 } },
      )

      expect(yield* append).toMatchObject([{ _tag: 'RoomPostsRead' }])
      expect(yield* append).toEqual([])
      expect(yield* unread(sql)).toEqual([['c', 1, 0]])

      yield* turnOffRoom(sql, current, 1)

      expect(yield* roomPost(sql, post.id)).toBeUndefined()
      expect(yield* unread(sql)).toEqual([])
      expect((yield* turnOffRoom(sql, current, 1)).changed).toBe(false)
    }),
  ))

test('a late turn off cannot delete a replacement log even with the same total', () =>
  scenario((sql, _store, addressed) =>
    Effect.gen(function* () {
      yield* savePost(sql, agent('first'))

      yield* savePost(sql, agent('second'))

      yield* turnOffRoom(sql, addressed, 2)

      yield* turnOnRoom(sql, target)

      yield* savePost(sql, agent('new'))

      for (const sequence of [2, 1]) {
        const result = yield* Effect.result(turnOffRoom(sql, addressed, sequence))

        expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'Changed' } })
      }

      expect(yield* roomPage(sql, yield* agentRoom(sql, a), { limit: 1 })).toMatchObject({
        total: 1,
        posts: [{ sequence: 1, text: 'new' }],
      })
    }),
  ))
