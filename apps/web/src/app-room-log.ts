import { roomLimits } from '@harness/contracts/room'
import { AsyncResult } from 'effect/reactivity'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import type { RoomQueries } from './app-room-queries.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { ReadRoomPosts } from './workspace/room-commands.ts'
import { roomLogSource } from './workspace/room-log-rows.ts'
import { onScreenRoom, roomKey } from './workspace/room-panel.ts'

type Cursor = { readonly key: string; readonly before: number }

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

const pendingPage = (scope: Parameters<typeof currentLog>[0], { key, before }: Cursor) => {
  const older = currentLog(scope, key)?.older

  return older?.status === 'Loading' && older.before === before ? older : undefined
}

const olderCursor = ({ older, page }: NonNullable<ReturnType<typeof currentLog>>) => {
  if (older?.status === 'Loading' || !(older?.hasMore ?? page.hasOlder)) {
    return
  }

  return (older?.posts[0] ?? page.posts[0])?.sequence
}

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
      page: { generation },
    } = log

    const posts = older?.posts ?? []

    return $.evolve({
      rooms: (rooms) => ({
        ...rooms,
        older: {
          key,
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
          onSuccess: ({ posts, hasOlder }) =>
            AppMessage.LoadedOlderPosts({ key, before, posts, hasOlder }),
          onFailure: () => AppMessage.FailedOlderPosts({ key, before }),
        }),
      ),
    )
  }),
  LoadedOlderPosts: AppDef.update('LoadedOlderPosts', ($, message) => {
    const older = pendingPage($, message)

    if (!older) {
      return $.model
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
