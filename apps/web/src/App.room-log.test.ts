import { expect, test } from 'bun:test'

import { RoomPostId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ReadRoomPosts } from './workspace/room-commands.ts'
import { roomKey } from './workspace/room-panel.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'
import { openedRoom } from './workspace/worker-panel.ts'

const target = { project: '/checkout', group: 'billing' }
const key = roomKey(target)
const cursor = { key, before: 51 }

const post = (sequence: number): RoomPost => ({
  id: RoomPostId.make(String(sequence)),
  sequence,
  at: sequence,
  author: { _tag: 'User' },
  text: 'Ready',
  mentions: [],
})

const stream = (sequence: number): WatchedRoom => {
  const firstPage = { posts: [post(sequence)], hasOlder: true, total: sequence }

  return { _tag: 'Opened', firstPage, ...firstPage, settings: { collaboration: true } }
}

const room = (group = target.group, rooms?: AppModel['rooms']) => {
  const current = { ...target, group }

  return Story.start(AppNoDeps, { selected: null })
    .given((model) => ({
      ...model,
      workerPanel: openedRoom(model.workerPanel, current),
      rooms: rooms ?? model.rooms,
    }))
    .loaded('workspace', { preview: false, threads: [], rooms: [current] })
    .loaded('room', stream(51))
    .keepPending('projects')
}

const loading = () =>
  room()
    .send(AppMessage.RequestedOlderPosts(cursor))
    .expectExact(ReadRoomPosts.make({ ...target, before: 51, limit: 50 }))
    .keepPending(ReadRoomPosts)

test('ignores an older page after the reader changes rooms', () => {
  const next = room('docs', loading().model.rooms)
  const prior = next.model.rooms

  next.send(AppMessage.LoadedOlderPosts({ ...cursor, posts: [post(50)], hasOlder: true }))

  expect(next.model.rooms).toBe(prior)
})

test('a gap frees the old cursor, and its late result cannot settle the replacement request', () => {
  const story = loading()
    .loaded('room', stream(201))
    .send(AppMessage.RequestedOlderPosts({ key, before: 201 }))
    .expectExact(
      ReadRoomPosts.make({ ...target, before: 51, limit: 50 }),
      ReadRoomPosts.make({ ...target, before: 201, limit: 50 }),
    )
    .keepPending(ReadRoomPosts)

  story.resolve(ReadRoomPosts.make({ ...target, before: 51, limit: 50 }), {
    posts: [post(50)],
    total: 51,
    hasOlder: true,
  })

  story.send(AppMessage.FailedOlderPosts(cursor))

  expect(story.model.rooms.older).toEqual({
    key,
    before: 201,
    status: 'Loading',
    posts: [],
    hasMore: true,
  })

  story.resolve(ReadRoomPosts, { posts: [post(200)], total: 201, hasOlder: true })

  expect(story.model.rooms.older?.posts).toEqual([post(200)])
})

test('loads one page at a time, keeps the rows on failure and retries the same cursor', () => {
  const story = loading()
    .send(AppMessage.RequestedOlderPosts(cursor))
    .expectExact(ReadRoomPosts.make({ ...target, before: 51, limit: 50 }))
    .resolve(ReadRoomPosts, { posts: [post(50)], total: 51, hasOlder: true })

  const next = AppMessage.RequestedOlderPosts({ key, before: 50 })

  story
    .send(AppMessage.RequestedOlderPosts(cursor))
    .expectNone()
    .send(next)
    .fail(ReadRoomPosts, new WorkspaceError({ reason: 'Unavailable' }))

  expect(story.model.rooms.older).toMatchObject({ status: 'Failed', posts: [post(50)] })

  story.send(next).resolve(ReadRoomPosts, { posts: [post(49)], total: 51, hasOlder: true })

  expect(story.model.rooms.older?.posts).toEqual([post(49), post(50)])

  story
    .loaded('room', stream(201))
    .send(AppMessage.RequestedOlderPosts({ key, before: 201 }))
    .expectExact(ReadRoomPosts.make({ ...target, before: 201, limit: 50 }))

  expect(story.model.rooms.older?.posts).toEqual([])
})
