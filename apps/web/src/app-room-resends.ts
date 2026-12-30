import { roomLimits } from '@harness/contracts/room'
import type { RoomId, RoomPost, RoomPostId, RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Equal } from 'effect'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import { PostToRoom } from './workspace/room-commands.ts'
import { activeRoomResends, resendBaseline, savedRoomPost } from './workspace/room-log-rows.ts'
import type { RoomPanel } from './workspace/room-panel.ts'
import { mutableDelivery } from './workspace/services/RoomWatch.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'

type Update = Parameters<typeof settled>[0]

type Editor = {
  readonly key: string
  readonly target: RoomSummary
  readonly members: ReadonlyArray<ThreadSummary>
  readonly live: Extract<WatchedRoom, { _tag: 'Opened' }> | undefined
}

const repeatable = (post: RoomPost, { members }: Editor) => {
  const { deliveries = [] } = post

  return (
    post.author._tag === 'User' &&
    !deliveries.some(({ state }) => state === 'Sending') &&
    deliveries.some(
      ({ state, reason, thread }) =>
        state === 'Question' ||
        (state === 'Failed' && reason !== 'Withdrawn') ||
        (state === 'Left' && members.some(({ id }) => id === thread)),
    )
  )
}

export const resendRoomPost = ($: Update, editor: Editor, post: RoomPostId) => {
  const { key, live } = editor

  if (!live || $.model.rooms.resending) {
    return $.model
  }

  const saved = savedRoomPost($.model.rooms, { key, post }, live)

  if (!saved || !repeatable(saved, editor)) {
    return $.model
  }

  const { deliveries = [] } = saved
  const attempts = activeRoomResends($.model, $.queries)
  const previous = attempts.find((attempt) => attempt.post === post)
  const generation = live.generation ?? 0
  const { room } = live

  return $.evolve({
    rooms: (rooms) => ({
      ...rooms,
      resending: post,
      resends: Arr.takeRight(
        [
          ...attempts.filter((attempt) => attempt.post !== post),
          { ...previous, key, room, post, error: null, generation, deliveries },
        ],
        roomLimits.page,
      ),
    }),
  }).run(
    PostToRoom.make({
      ...editor.target,
      room,
      post,
      text: saved.text,
      mentions: saved.marks ?? [],
      resend: true,
    }).pipe(
      Command.match({
        onSuccess: ({ deliveries }) =>
          AppMessage.SettledRoomResend({
            key,
            room,
            post,
            error: null,
            deliveries: deliveries ?? [],
          }),
        onFailure: (error) => AppMessage.SettledRoomResend({ key, room, post, error }),
      }),
    ),
  )
}

const settledHistory = (
  older: RoomPanel['older'],
  room: RoomId,
  post: RoomPostId,
  before: RoomPost['deliveries'],
  deliveries: RoomPost['deliveries'],
) => {
  if (older?.room !== room || !deliveries || mutableDelivery({ deliveries })) {
    return
  }

  const index = older.posts.findIndex(({ id }) => id === post)
  const saved = older.posts[index]

  return saved && saved.deliveries === before
    ? { ...older, posts: older.posts.with(index, { ...saved, deliveries }) }
    : undefined
}

const settled = AppDef.update('SettledRoomResend', ($, { key, room, post, error, deliveries }) => {
  const { rooms } = $.model

  if (rooms.resending !== post) {
    return $.model
  }

  let { older } = rooms

  const resends = activeRoomResends($.model, $.queries).flatMap((attempt) => {
    if (attempt.key !== key || attempt.room !== room || attempt.post !== post) {
      return [attempt]
    }

    if (error) {
      return [{ ...attempt, error }]
    }

    const before = resendBaseline(attempt)

    const updated = settledHistory(older, room, post, before, deliveries)

    if (updated) {
      older = updated

      return []
    }

    return deliveries && !Equal.equals(before, deliveries)
      ? [{ ...attempt, receipt: { before, deliveries } }]
      : []
  })

  return $.evolve({ rooms: { ...rooms, older, resending: null, resends } })
})

export const roomResendUpdates = {
  SettledRoomResend: settled,
  ExpiredRoomResends: AppDef.update('ExpiredRoomResends', ($) =>
    $.evolve({
      rooms: { ...$.model.rooms, resends: activeRoomResends($.model, $.queries) },
    }),
  ),
}
