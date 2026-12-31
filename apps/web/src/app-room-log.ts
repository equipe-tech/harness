import { roomLimits } from '@harness/contracts/room'
import { Record } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { RoomQueries } from './app-room-queries.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { ReadRoomPosts } from './workspace/room-commands.ts'
import { roomLogSource } from './workspace/room-log-rows.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'

type Cursor = { readonly key: string; readonly before: number; readonly request: number }

const currentLog = (
  { model, queries: { room } }: { readonly model: AppModel; readonly queries: RoomQueries },
  key: string,
) => {
  const target = onScreenRoom(model)

  if (
    !target ||
    roomKey(target) !== key ||
    !AsyncResult.isSuccess(room) ||
    room.value._tag !== 'Opened'
  ) {
    return
  }

  return { target, ...roomLogSource(key, room.value, model.rooms) }
}

const pendingPage = (scope: Parameters<typeof currentLog>[0], { key, before, request }: Cursor) => {
  if (request !== scope.model.rooms.olderSequence) {
    return
  }

  const older = currentLog(scope, key)?.older

  return older?.status === 'Loading' && older.before === before ? older : undefined
}

const olderCursor = ({ older, page }: NonNullable<ReturnType<typeof currentLog>>) => {
  if (older?.status === 'Loading' || !(older?.hasMore ?? page.hasOlder)) {
    return
  }

  return (older?.posts[0] ?? page.posts[0])?.sequence
}

export const caughtUp = AppDef.update('CaughtUpRoom', ($, { key, room, total }) => {
  const { rooms } = $.model
  const posts = rooms.accepted[key] ?? []
  const kept = posts.filter((post) => total !== null && post.room === room && post.sequence > total)
  const older = total === null && rooms.older?.key === key ? null : rooms.older

  if (kept.length === posts.length && older === rooms.older) {
    return $.model
  }

  const accepted = kept.length
    ? { ...rooms.accepted, [key]: kept }
    : Record.remove(rooms.accepted, key)

  return $.evolve({ rooms: { ...rooms, older, accepted } })
})

export const roomLogUpdates = {
  UpdatedOlderDeliveries: AppDef.update('UpdatedOlderDeliveries', ($, { key }) => {
    const older = currentLog($, key)?.older

    return older ? $.evolve({ rooms: (rooms) => ({ ...rooms, older }) }) : $.model
  }),
  DroppedOlderPosts: AppDef.update('DroppedOlderPosts', ($, { key }) =>
    $.model.rooms.older?.key === key && !currentLog($, key)?.older
      ? $.evolve({ rooms: (rooms) => ({ ...rooms, older: null }) })
      : $.model,
  ),
  RequestedOlderPosts: AppDef.update('RequestedOlderPosts', ($, { key, before }) => {
    const log = currentLog($, key)

    if (!log || olderCursor(log) !== before) {
      return $.model
    }

    const {
      target,
      older,
      page: { generation, room },
    } = log

    const posts = older?.posts ?? []
    const request = $.model.rooms.olderSequence + 1

    return $.evolve({
      rooms: (rooms) => ({
        ...rooms,
        olderSequence: request,
        older: {
          key,
          room,
          before,
          posts,
          ...(older?.streamStart !== undefined && { streamStart: older.streamStart }),
          hasMore: true,
          status: 'Loading',
          ...(generation !== undefined && { generation }),
        },
      }),
    }).run(
      ReadRoomPosts.make({ ...target, before, limit: roomLimits.page }).pipe(
        Command.match({
          onSuccess: ({ room, posts, hasOlder }) =>
            AppMessage.LoadedOlderPosts({ key, before, request, room, posts, hasOlder }),
          onFailure: () => AppMessage.FailedOlderPosts({ key, before, request }),
        }),
      ),
    )
  }),
  LoadedOlderPosts: AppDef.update('LoadedOlderPosts', ($, message) => {
    const older = pendingPage($, message)

    if (!older) {
      return $.model
    }

    if (older.room !== message.room) {
      return $.evolve({ rooms: (rooms) => ({ ...rooms, older: { ...older, status: 'Failed' } }) })
    }

    const posts = [...message.posts, ...older.posts]

    return $.evolve({
      rooms: (rooms) => ({
        ...rooms,
        older: { ...older, posts, hasMore: message.hasOlder, status: 'Idle' },
      }),
    })
  }),
  FailedOlderPosts: AppDef.update('FailedOlderPosts', ($, message) => {
    const older = pendingPage($, message)

    return older
      ? $.evolve({ rooms: (rooms) => ({ ...rooms, older: { ...older, status: 'Failed' } }) })
      : $.model
  }),
}
