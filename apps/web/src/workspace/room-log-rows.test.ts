import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { RoomId, RoomPostId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'

import { joinedOlderPosts, roomRows, withAcceptedPosts } from './room-log-rows.ts'
import type { WatchedRoom } from './services/RoomWatch.ts'

const receipt = (sequence: number): RoomPost => ({
  id: RoomPostId.make(String(sequence)),
  sequence,
  at: sequence,
  author: { _tag: 'User' },
  text: 'Ready',
  mentions: [],
})

test('only receipts ahead of the stream join the log, in order, even after a page reset', () => {
  const page = {
    room: RoomId.make('log'),
    posts: [receipt(9), receipt(10)],
    total: 10,
    hasOlder: true,
  }

  const waiting = [receipt(12), receipt(8), receipt(10), receipt(11)].map((post) => ({
    ...post,
    room: page.room,
  }))

  expect(withAcceptedPosts(page, waiting).map(({ sequence }) => sequence)).toEqual([9, 10, 11, 12])
  expect(withAcceptedPosts(page, waiting)).toBe(withAcceptedPosts(page, waiting))
})

test('a replacement room never joins history at the same cursor', () => {
  const firstPage = { room: RoomId.make('new'), posts: [receipt(51)], hasOlder: true, total: 51 }

  const page = {
    ...firstPage,
    firstPage,
    _tag: 'Opened',
    settings: { collaboration: true },
  } satisfies WatchedRoom

  expect(
    joinedOlderPosts('key', page, {
      key: 'key',
      room: RoomId.make('old'),
      before: 51,
      status: 'Idle',
      posts: [receipt(50)],
      hasMore: true,
    }),
  ).toBeNull()
})

test('groups only the same author and audience within five minutes on the same local day', () => {
  const api = ThreadId.make('api')
  const payment = ThreadId.make('payment')
  const midnight = new Date(2026, 11, 30).getTime()

  const addressed = (sequence: number, minutes: number, ...mentions: Array<ThreadId>) => ({
    ...receipt(sequence),
    at: midnight + minutes * 60_000,
    mentions,
  })

  const rows = roomRows([
    addressed(1, -1, api),
    addressed(2, 1, api),
    addressed(3, 5, api),
    addressed(4, 6, payment),
    addressed(5, 11, payment),
    addressed(6, 12),
    { ...addressed(7, 13), author: { _tag: 'Thread', thread: api } },
    { ...addressed(8, 14), author: { _tag: 'Thread', thread: payment } },
  ])

  expect(rows.map(({ consecutive }) => consecutive)).toEqual([
    false,
    false,
    true,
    false,
    false,
    false,
    false,
    false,
  ])

  expect(rows.filter(({ newDay }) => newDay).map(({ post }) => post.sequence)).toEqual([1, 2])
})
