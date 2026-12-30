import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomId } from '@harness/contracts/room'
import type { RoomDelivery, RoomFrame } from '@harness/contracts/room'
import { Array as Arr, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { post } from '../../room-post.fixture.ts'
import { requestProtocol } from '../../workspace-rpc.test-utils.ts'
import { joinedOlderPosts, roomLogPosts, roomLogSource } from '../room-log-rows.ts'
import { initialRooms } from '../room-panel.ts'
import type { RoomPanel } from '../room-panel.ts'
import { RoomWatch } from './RoomWatch.ts'
import type { WatchedRoom } from './RoomWatch.ts'
import { workspaceWatches } from './WorkspaceClient.ts'

const target = { project: '/work', group: 'release' }

const room = RoomId.make('room')

const opened = (start: number, total: number, id = room): RoomFrame => ({
  room: id,
  _tag: 'Opened',
  settings: { collaboration: true },
  posts: Arr.range(start, total).map(post),
  hasOlder: start > 1,
  total,
})

const sequences = (room: WatchedRoom | undefined) =>
  room?._tag === 'Opened' ? room.posts.map(({ sequence }) => sequence) : []

const watches = (protocol: ReturnType<typeof requestProtocol>) =>
  workspaceWatches(protocol, { token: () => undefined, lock: () => undefined })

const snapshots = (...frames: [RoomFrame, ...Array<RoomFrame>]) => {
  const protocol = requestProtocol(({ id }, write) =>
    write({ _tag: 'Chunk', requestId: id, values: frames }),
  )

  return Effect.gen(function* () {
    const watch = yield* RoomWatch

    return yield* watch(target).pipe(Stream.take(frames.length), Stream.runCollect)
  }).pipe(Effect.provide(watches(protocol)), Effect.timeout('30 seconds'), Effect.runPromise)
}

test('overlapping pages keep one copy of every post, but a gap discards the held log', async () => {
  const [, joined, reset] = await snapshots(opened(101, 150), opened(120, 169), opened(200, 249))

  expect(sequences(joined)).toEqual(Arr.range(101, 169))
  expect(sequences(reset)).toEqual(Arr.range(200, 249))
})

test('a touching page from a replacement room never retains the old log', async () => {
  const [, replaced] = await snapshots(opened(1, 2), opened(3, 4, RoomId.make('other')))

  expect(sequences(replaced)).toEqual([3, 4])
})

test('a replayed post keeps its delivery and a room turned off forgets its log', async () => {
  const thread = ThreadId.make('api')
  const saved = post(2)

  const [, , , , changed, off, reopened] = await snapshots(
    opened(1, 1),
    { _tag: 'Posted', posts: [saved], total: 2 },
    { _tag: 'Delivered', post: saved.id, deliveries: [{ thread, state: 'Sent' }] },
    { _tag: 'Posted', posts: [saved, post(3)], total: 3 },
    { _tag: 'Changed', settings: { collaboration: false } },
    { _tag: 'Off' },
    opened(4, 5),
  )

  expect(sequences(changed)).toEqual([1, 2, 3])
  expect(changed).toMatchObject({ settings: { collaboration: false }, total: 3 })

  expect(changed?._tag === 'Opened' && changed.posts[1]?.deliveries).toEqual([
    { thread, state: 'Sent' },
  ])

  expect(off).toEqual({ _tag: 'Off' })
  expect(sequences(reopened)).toEqual([4, 5])
})

test('a dropped connection marks the held room until the new first page joins it', async () => {
  let reconnect = false

  const protocol = requestProtocol(({ id }, write) => {
    if (reconnect) {
      return write({ _tag: 'Chunk', requestId: id, values: [opened(3, 4)] })
    }

    reconnect = true

    return Effect.andThen(
      write({ _tag: 'Chunk', requestId: id, values: [opened(1, 2)] }),
      write({
        _tag: 'Exit',
        requestId: id,
        exit: {
          _tag: 'Failure',
          cause: [{ _tag: 'Fail', error: { _tag: 'WorkspaceError', reason: 'Unavailable' } }],
        },
      }),
    )
  })

  await Effect.gen(function* () {
    const watch = yield* RoomWatch
    const pull = yield* Stream.toPull(watch(target))
    const [initial] = yield* pull
    const [held] = yield* pull

    expect(held).toEqual({ ...initial, reconnecting: true })
    expect(sequences(held)).toEqual([1, 2])

    const next = yield* Effect.forkChild(pull, { startImmediately: true })

    yield* TestClock.adjust('1 second')

    const [restored] = yield* Fiber.join(next)

    expect(sequences(restored)).toEqual([1, 2, 3, 4])
    expect(restored.reconnecting).toBeUndefined()
    expect(restored).toMatchObject({ hasOlder: false, total: 4 })
  }).pipe(
    Effect.scoped,
    Effect.provide(watches(protocol)),
    Effect.provide(TestClock.layer()),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )
})

const thread = ThreadId.make('billing')

test('a refreshed resend needs one subscription update and a newer delivery wins before it', async () => {
  const deliveries: ReadonlyArray<RoomDelivery> = [{ thread, state: 'Question' }]
  const saved = { ...post(1), deliveries }

  const first: RoomFrame = {
    room,
    _tag: 'Opened',
    settings: { collaboration: true },
    posts: [saved],
    total: 1,
    hasOlder: false,
  }

  const [, fresh, changed] = await snapshots(first, first, {
    _tag: 'Delivered',
    post: saved.id,
    deliveries: [{ thread, state: 'Question' }],
  })

  if (fresh?._tag !== 'Opened' || changed?._tag !== 'Opened') {
    throw new Error('Missing reconnected room')
  }

  const key = 'release'

  const rooms = {
    ...initialRooms({}),
    resending: saved.id,
    resends: [{ key, room, post: saved.id, error: null, generation: 0, deliveries }],
  }

  const { active } = roomLogSource(key, fresh, rooms)

  expect(active).toHaveLength(1)
  expect(active).not.toBe(rooms.resends)
  expect(roomLogSource(key, fresh, { ...rooms, resends: active }).active).toBe(active)
  expect(roomLogSource(key, changed, rooms).active).toEqual([])
})

test('older pages use only the latest delivery even when loaded after both frames', async () => {
  const saved = post(50)

  const older = {
    room,
    key: 'release',
    before: 51,
    status: 'Idle',
    hasMore: true,
    posts: [{ ...saved, deliveries: [{ thread, state: 'Failed' }] }],
  } satisfies RoomPanel['older']

  const [, sending, delivered] = await snapshots(
    opened(51, 100),
    { _tag: 'Delivered', post: saved.id, deliveries: [{ thread, state: 'Sending' }] },
    { _tag: 'Delivered', post: saved.id, deliveries: [{ thread, state: 'Sent' }] },
  )

  const states = [sending, delivered].map((page) =>
    page?._tag === 'Opened'
      ? joinedOlderPosts('release', page, older)?.posts[0]?.deliveries?.[0]?.state
      : undefined,
  )

  expect(states).toEqual(['Sending', 'Sent'])
})

test('the immutable suffix of the prefix still touches the new first page', async () => {
  const [, , , restored] = await snapshots(
    opened(1, 4),
    { _tag: 'Delivered', post: post(2).id, deliveries: [{ thread, state: 'Question' }] },
    {
      _tag: 'Delivered',
      post: post(3).id,
      deliveries: [{ thread, state: 'Failed', reason: 'Withdrawn' }],
    },
    opened(5, 6),
  )

  expect(sequences(restored)).toEqual([3, 4, 5, 6])
  expect(restored).toMatchObject({ hasOlder: true })
})

test('a reconnect keeps only the immutable suffix of loaded history', async () => {
  const [, restored] = await snapshots(opened(4, 5), opened(4, 5))

  const older = {
    key: 'release',
    room,
    before: 4,
    status: 'Idle',
    hasMore: false,
    posts: [post(1), { ...post(2), deliveries: [{ thread, state: 'Failed' }] }, post(3)],
  } satisfies RoomPanel['older']

  const kept = restored?._tag === 'Opened' && joinedOlderPosts('release', restored, older)

  expect(kept).toMatchObject({ posts: [post(3)], hasMore: true })
})

const mutable = ['Sending', 'Question', 'Failed', 'Left'] satisfies Array<RoomDelivery['state']>

test.each(mutable)(
  'a new first page discards a stream prefix with a %s delivery',
  async (state) => {
    const [, , restored] = await snapshots(
      opened(1, 50),
      { _tag: 'Delivered', post: post(1).id, deliveries: [{ thread, state }] },
      opened(2, 51),
    )

    expect(sequences(restored)[0]).toBe(2)
    expect(restored).toMatchObject({ hasOlder: true })
  },
)

test('delivery still reaches a stream prefix reloaded as an older page after a resend', async () => {
  const saved = post(1)

  const [, , restored] = await snapshots(opened(1, 50), opened(2, 51), {
    _tag: 'Delivered',
    post: saved.id,
    deliveries: [{ thread, state: 'Sent' }],
  })

  const older = {
    room,
    key: 'release',
    before: 2,
    streamStart: 2,
    generation: 1,
    status: 'Idle',
    hasMore: false,
    posts: [{ ...saved, deliveries: [{ thread, state: 'Sending' }] }],
  } satisfies RoomPanel['older']

  const rooms = { ...initialRooms({}), older }
  const rows = restored?._tag === 'Opened' && roomLogPosts(rooms, 'release', restored)

  expect(rows && rows.posts[0]?.deliveries).toEqual([{ thread, state: 'Sent' }])
})

test.each(mutable)('a reconnected page discards a %s delivery from older rows', async (state) => {
  const [first, restored] = await snapshots(opened(51, 100), opened(51, 100))

  const older = {
    room,
    key: 'release',
    before: 51,
    status: 'Idle',
    hasMore: true,
    posts: [{ ...post(50), deliveries: [{ thread, state }] }],
  } satisfies RoomPanel['older']

  const previous = (page: WatchedRoom | undefined) =>
    page?._tag === 'Opened' ? joinedOlderPosts('release', page, older) : undefined

  expect(previous(first)?.posts[0]?.sequence).toBe(50)
  expect(previous(restored)).toBeNull()
})
