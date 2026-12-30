import { roomLimits } from '@harness/contracts/room'
import type { RoomPost, RoomPostId, RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Equal } from 'effect'
import { Command } from 'effect/ui'

import { AppDef } from './app-definition.ts'
import { AppMessage } from './app-state.ts'
import { PostToRoom } from './workspace/room-commands.ts'
import { activeRoomResends, savedRoomPost } from './workspace/room-log-rows.ts'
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

  return $.evolve({
    rooms: (rooms) => ({
      ...rooms,
      resending: post,
      resends: Arr.takeRight(
        [
          ...attempts.filter((attempt) => attempt.post !== post),
          { ...previous, key, post, error: null, generation, deliveries },
        ],
        roomLimits.page,
      ),
    }),
  }).run(
    PostToRoom.make({
      ...editor.target,
      post,
      text: saved.text,
      mentions: saved.marks ?? [],
      resend: true,
    }).pipe(
      Command.match({
        onSuccess: ({ deliveries }) =>
          AppMessage.SettledRoomResend({ key, post, error: null, deliveries: deliveries ?? [] }),
        onFailure: (error) => AppMessage.SettledRoomResend({ key, post, error }),
      }),
    ),
  )
}

const settled = AppDef.update('SettledRoomResend', ($, { key, post, error, deliveries }) => {
  const { rooms } = $.model

  if (rooms.resending !== post) {
    return $.model
  }

  const resends = activeRoomResends($.model, $.queries).flatMap((attempt) => {
    if (attempt.key !== key || attempt.post !== post) {
      return [attempt]
    }

    if (error) {
      return [{ ...attempt, error }]
    }

    const before = attempt.receipt?.before ?? attempt.deliveries

    return deliveries && !Equal.equals(before, deliveries)
      ? [{ ...attempt, receipt: { before, deliveries } }]
      : []
  })

  return $.evolve({ rooms: { ...rooms, resending: null, resends } })
})

export const roomResendUpdates = {
  SettledRoomResend: settled,
  ExpiredRoomResends: AppDef.update('ExpiredRoomResends', ($) =>
    $.evolve({
      rooms: { ...$.model.rooms, resends: activeRoomResends($.model, $.queries) },
    }),
  ),
}
