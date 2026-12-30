import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { RoomFrame, RoomPost } from '@harness/contracts/room'
import { Array as Arr, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import { requestProtocol } from '../../workspace-rpc.test-utils.ts'
import { RoomWatch } from './RoomWatch.ts'
import type { WatchedRoom } from './RoomWatch.ts'
import { workspaceWatches } from './WorkspaceClient.ts'

const target = { project: '/work', group: 'release' }

const post = (sequence: number): RoomPost => ({
  id: RoomPostId.make(String(sequence)),
  sequence,
  at: sequence,
  author: { _tag: 'User' },
  text: 'Ready',
  mentions: [],
})

const opened = (start: number, total: number): RoomFrame => ({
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
