import { expect, test } from 'bun:test'

import { RoomPostId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'

import { withAcceptedPosts } from './room-log-rows.ts'

const receipt = (sequence: number): RoomPost => ({
  id: RoomPostId.make(String(sequence)),
  sequence,
  at: sequence,
  author: { _tag: 'User' },
  text: 'Ready',
  mentions: [],
})

test('only receipts ahead of the stream join the log, in order, even after a page reset', () => {
  const page = { posts: [receipt(9), receipt(10)], total: 10, hasOlder: true }
  const waiting = [receipt(12), receipt(8), receipt(10), receipt(11)]

  expect(withAcceptedPosts(page, waiting).map(({ sequence }) => sequence)).toEqual([9, 10, 11, 12])
  expect(withAcceptedPosts(page, waiting)).toBe(withAcceptedPosts(page, waiting))
})
