import { expect, test } from 'bun:test'

import { RoomId, RoomPostId } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { post } from './room-post.fixture.ts'
import { roomStory, postedMessage, openPage } from './room-posts.fixture.ts'
import { ReadRoomPosts } from './workspace/room-commands.ts'
import { roomKey } from './workspace/room-panel.ts'
import { SaveRoomDraft } from './workspace/saved-room-drafts.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'
import { openedRoom } from './workspace/worker-panel.ts'

const target = { project: '/checkout', group: 'billing' }
const key = roomKey(target)
const cursor = { key, before: 51 }

const original = RoomId.make('original')
const replacement = RoomId.make('replacement')

const replaced = (sequence: number) => ({
  ...post(sequence),
  id: RoomPostId.make('replacement-' + sequence),
})

const stream = (sequence: number, room = original): WatchedRoom => {
  const firstPage = {
    room,
    posts: [room === original ? post(sequence) : replaced(sequence)],
    hasOlder: true,
    total: sequence,
  }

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

const matches = (name: string) => name.startsWith('room-echo')

test('an older echo settles a lost reply only in its original room and saves the next draft', () => {
  const { echoed, request, message } = postedMessage
  const key = roomKey(request)
  const next = { text: 'Next', mentions: [] }

  const restored = (room: RoomId) =>
    roomStory([{ key, message: next, outgoing: { request, message, since: 5 } }])
      .loaded('room', openPage({ room, posts: [post(7)], total: 7, hasOlder: true }))
      .send(AppMessage.RequestedOlderPosts({ key, before: 7 }))
      .resolve(ReadRoomPosts, { room, posts: [echoed], total: 7, hasOlder: true })

  expect(restored(replacement).subscriptions.some(matches)).toBe(false)

  const story = restored(original)
  const echo = story.subscriptions.find(matches)

  expect(echo).toBeDefined()

  story
    .subscription(echo ?? '', AppMessage.EchoedRoomPost({ key, post: request.post }))
    .expectExact(SaveRoomDraft.make({ key, message: next, outgoing: null }))

  expect(story.model.rooms.drafts[key]?.outgoing).toBeNull()
})

const loading = () =>
  room()
    .send(AppMessage.RequestedOlderPosts(cursor))
    .expectExact(ReadRoomPosts.make({ ...target, before: 51, limit: 50 }))
    .keepPending(ReadRoomPosts)

test('ignores an older page after the reader changes rooms', () => {
  const next = room('docs', loading().model.rooms)
  const prior = next.model.rooms

  next.send(
    AppMessage.LoadedOlderPosts({
      ...cursor,
      room: original,
      request: 1,
      posts: [post(50)],
      hasOlder: true,
    }),
  )

  expect(next.model.rooms).toBe(prior)
})

const reloaded = (id: RoomId) =>
  loading()
    .loaded('room', { _tag: 'Off' })
    .send(AppMessage.CaughtUpRoom({ key, room: null, total: null }))
    .loaded('room', stream(51, id))
    .send(AppMessage.RequestedOlderPosts(cursor))
    .keepPending(ReadRoomPosts)

const firstReply = { room: original, posts: [post(50)], total: 51, hasOlder: true }
const secondReply = { ...firstReply, room: replacement, posts: [replaced(50)] }

test('a page pending across Off cannot fill the same cursor in a new room', () => {
  const story = reloaded(replacement)
  const pending = story.model.rooms.older

  story.resolve(ReadRoomPosts, firstReply)

  expect(story.model.rooms.older).toBe(pending)

  story.resolve(ReadRoomPosts, secondReply)

  expect(story.model.rooms.older?.posts).toEqual([replaced(50)])
})

test('a late failure cannot fail a new request at the same cursor in the same room', () => {
  const story = reloaded(original)
  const pending = story.model.rooms.older

  story.fail(ReadRoomPosts, new WorkspaceError({ reason: 'Unavailable' }))

  expect(story.model.rooms.older).toBe(pending)

  story.resolve(ReadRoomPosts, firstReply)

  expect(story.model.rooms.older?.posts).toEqual([post(50)])
})

test('a reply from a replacement log cannot supply the pending history', () => {
  const story = loading().resolve(ReadRoomPosts, secondReply)

  expect(story.model.rooms.older).toMatchObject({ status: 'Failed', posts: [] })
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
    room: original,
    posts: [post(50)],
    total: 51,
    hasOlder: true,
  })

  story.send(AppMessage.FailedOlderPosts({ ...cursor, request: 1 }))

  expect(story.model.rooms.older).toEqual({
    key,
    room: original,
    before: 201,
    status: 'Loading',
    posts: [],
    hasMore: true,
  })

  story.resolve(ReadRoomPosts, { room: original, posts: [post(200)], total: 201, hasOlder: true })

  expect(story.model.rooms.older?.posts).toEqual([post(200)])
})

test('loads one page at a time, keeps the rows on failure and retries the same cursor', () => {
  const story = loading()
    .send(AppMessage.RequestedOlderPosts(cursor))
    .expectExact(ReadRoomPosts.make({ ...target, before: 51, limit: 50 }))
    .resolve(ReadRoomPosts, { room: original, posts: [post(50)], total: 51, hasOlder: true })

  const next = AppMessage.RequestedOlderPosts({ key, before: 50 })

  story
    .send(AppMessage.RequestedOlderPosts(cursor))
    .expectNone()
    .send(next)
    .fail(ReadRoomPosts, new WorkspaceError({ reason: 'Unavailable' }))

  expect(story.model.rooms.older).toMatchObject({ status: 'Failed', posts: [post(50)] })

  story
    .send(next)
    .resolve(ReadRoomPosts, { room: original, posts: [post(49)], total: 51, hasOlder: true })

  expect(story.model.rooms.older?.posts).toEqual([post(49), post(50)])

  story
    .loaded('room', stream(201))
    .send(AppMessage.RequestedOlderPosts({ key, before: 201 }))
    .expectExact(ReadRoomPosts.make({ ...target, before: 201, limit: 50 }))

  expect(story.model.rooms.older?.posts).toEqual([])
})
