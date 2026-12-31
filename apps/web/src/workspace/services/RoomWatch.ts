import { RoomFrame, roomLimits, RoomPage, RoomSettings } from '@harness/contracts/room'
import type { RoomPost, RoomSummary } from '@harness/contracts/room'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Context, Effect, Layer, Schema, Stream } from 'effect'
import type { Schedule } from 'effect'

import { roomPostIndex } from '../room-post-index.ts'
import type { OpenWatch } from './WorkspaceClient.ts'

const reconnecting = Schema.optionalKey(Schema.Literal(true))

export const WatchedRoom = Schema.TaggedUnion({
  Off: { reconnecting },
  Opened: {
    ...RoomPage.fields,
    settings: RoomSettings,
    firstPage: RoomPage,
    generation: Schema.optionalKey(Schema.Natural),
    olderDeliveries: Schema.optionalKey(Schema.Array(RoomFrame.cases.Delivered)),
    reconnecting,
  },
})

export type WatchedRoom = typeof WatchedRoom.Type

type Opened = typeof WatchedRoom.cases.Opened.Type

export class RoomWatch extends Context.Service<
  RoomWatch,
  (target: RoomSummary) => Stream.Stream<WatchedRoom, WorkspaceError>
>()('web/RoomWatch') {}

export const mutableDelivery = (post: Pick<RoomPost, 'deliveries'>) =>
  post.deliveries?.some(
    ({ state, reason }) => state === 'Sending' || (state !== 'Sent' && reason !== 'Withdrawn'),
  ) === true

const joinedPage = (held: Opened, page: RoomPage): RoomPage => {
  const first = page.posts[0]
  const start = held.posts[0]

  if (!first || !start || page.total < held.total || first.sequence > held.total + 1) {
    return page
  }

  const prefix = first.sequence - start.sequence

  if (prefix <= 0 || (prefix < held.posts.length && held.posts[prefix]?.id !== first.id)) {
    return page
  }

  const kept = held.posts.slice(0, prefix)
  const cut = kept.findLastIndex(mutableDelivery) + 1

  return {
    room: page.room,
    posts: [...kept.slice(cut), ...page.posts],
    hasOlder: cut > 0 || held.hasOlder,
    total: page.total,
  }
}

const updatedDeliveries = (
  held: Opened,
  frame: Extract<RoomFrame, { _tag: 'Delivered' }>,
): Opened => {
  const { post, deliveries } = frame
  const index = roomPostIndex(held.posts).get(post) ?? -1
  const previous = held.posts[index]

  if (previous) {
    held = { ...held, posts: held.posts.with(index, { ...previous, deliveries }) }

    if (previous.sequence >= (held.firstPage.posts[0]?.sequence ?? 1)) {
      return held
    }
  }

  const other = held.olderDeliveries?.filter((entry) => entry.post !== post) ?? []

  return { ...held, olderDeliveries: Arr.takeRight([...other, frame], roomLimits.page) }
}

const contiguous = (posts: ReadonlyArray<RoomPost>, total: number) =>
  posts.length === 0
    ? total === 0
    : total >= posts.length &&
      posts.every(({ sequence }, index) => sequence === total - posts.length + index + 1)

const appendedPosts = (
  held: Opened,
  { posts, total }: Extract<RoomFrame, { _tag: 'Posted' }>,
): Opened | undefined => {
  if (!contiguous(posts, total) || posts[0].sequence > held.total + 1) {
    return undefined
  }

  const added = posts.filter(({ sequence }) => sequence > held.total)

  return added.length === 0 ? held : { ...held, posts: [...held.posts, ...added], total }
}

const openedRoomPage = (
  held: WatchedRoom | undefined,
  frame: Extract<RoomFrame, { _tag: 'Opened' }>,
): Opened | undefined => {
  const { room, posts, total, hasOlder, settings } = frame

  if (!contiguous(posts, total)) {
    return undefined
  }

  const firstPage = { room, posts, total, hasOlder }

  const page =
    held?._tag === 'Opened' && held.room === room ? joinedPage(held, firstPage) : firstPage

  return {
    _tag: 'Opened',
    settings,
    ...page,
    firstPage,
    ...(held?._tag === 'Opened' && { generation: (held.generation ?? 0) + 1 }),
  }
}

const followedRoom = (held: WatchedRoom | undefined, frame: RoomFrame): WatchedRoom | undefined => {
  if (frame._tag === 'Off') {
    return frame
  }

  if (frame._tag === 'Opened') {
    return openedRoomPage(held, frame)
  }

  if (held?._tag !== 'Opened' || held.reconnecting) {
    return undefined
  }

  switch (frame._tag) {
    case 'Changed':
      return { ...held, settings: frame.settings }
    case 'Delivered':
      return updatedDeliveries(held, frame)
    case 'Posted':
      return appendedPosts(held, frame)
  }
}

const unavailable = () => new WorkspaceError({ reason: 'Unavailable' })

export const roomWatch = (
  open: OpenWatch,
  watchRetry: Schedule.Schedule<unknown, WorkspaceError>,
  unknownRequest: (defect: unknown) => boolean,
) =>
  Layer.succeed(RoomWatch, (target) =>
    Stream.suspend(() => {
      let held: WatchedRoom | undefined

      return open((client, headers) =>
        client.WatchRoom(target, { headers, streamBufferSize: 0 }),
      ).pipe(
        Stream.catchDefect((defect) =>
          Stream.fail(
            unknownRequest(defect)
              ? new WorkspaceError({ reason: 'ServerOutdated' })
              : unavailable(),
          ),
        ),
        Stream.mapEffect((frame) => {
          const next = followedRoom(held, frame)

          if (next === undefined) {
            return Effect.fail(unavailable())
          }

          held = next

          return Effect.succeed(next)
        }),
        Stream.concat(Stream.fail(unavailable())),
        Stream.catch((error) => {
          if (error.reason !== 'Unavailable' || !held || held.reconnecting) {
            return Stream.fail(error)
          }

          held = { ...held, reconnecting: true }

          return Stream.succeed(held).pipe(Stream.concat(Stream.fail(error)))
        }),
        Stream.retry(watchRetry),
      )
    }),
  )
