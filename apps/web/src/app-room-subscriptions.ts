import type { RoomId, RoomSummary } from '@harness/contracts/room'
import { Stream } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Subscription } from 'effect/ui'

import { listedThread } from './app-queries.ts'
import type { RoomQueries } from './app-room-queries.ts'
import { openThread } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import type { AppModel } from './app-state.ts'
import { roomPause } from './workspace/room-budget.ts'
import { provesMissing } from './workspace/room-draft.ts'
import { activeRoomResends, roomLogSource, savedRoomPost } from './workspace/room-log-rows.ts'
import { roomMemberRows, roomMembers } from './workspace/room-members.ts'
import { onScreenRoom, openRoomQuestion, roomKey } from './workspace/room-panel.ts'
import type { RoomPanel } from './workspace/room-panel.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'

export const lostThreadAnswer = (model: AppModel, { thread }: RoomQueries) => {
  const answer = model.rooms.threadAnswer

  if (!answer) {
    return undefined
  }

  const detail = openThread(thread, answer.thread)

  return model.composing ||
    detail?.starting ||
    detail?.pendingQuestion?.toolCallId !== answer.toolCallId
    ? answer
    : undefined
}

const lostQuestion = (model: AppModel, { workspace }: RoomQueries) => {
  const { question, answering } = model.rooms

  if (typeof question === 'string' || !AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const { thread, sequence } = question
  const member = listedThread(workspace, thread)

  if (member && openRoomQuestion(model, member)) {
    return undefined
  }

  if (answering !== null && member?.status === 'Waiting' && member.alert?.sequence === sequence) {
    return Subscription.make('room-lost-answer', [thread, answering.toolCallId], () =>
      Stream.make(AppMessage.LostRoomAnswer(answering)),
    )
  }

  return Subscription.make('room-lost-question', [thread, sequence], () =>
    Stream.make(AppMessage.LostRoomQuestion({ thread, sequence })),
  )
}

const firstQuestion = (model: AppModel, { workspace, room }: RoomQueries, target: RoomSummary) => {
  if (
    model.rooms.question !== 'First' ||
    model.rooms.answering ||
    !AsyncResult.isSuccess(workspace) ||
    !workspace.value.rooms ||
    (AsyncResult.isSuccess(room) && room.value._tag === 'Off')
  ) {
    return undefined
  }

  const members = roomMembers(workspace.value.threads, target, model.archives)
  const { first } = roomMemberRows(members)

  return (
    first !== undefined &&
    Subscription.make('room-question', [first.thread, first.sequence], () =>
      Stream.make(AppMessage.OpenedRoomQuestion(first)),
    )
  )
}

const caughtUp = (key: string, total: number | null, room: RoomId | null = null) =>
  Subscription.make('room-caught-up', [key, room, total], () =>
    Stream.make(AppMessage.CaughtUpRoom({ key, room, total })),
  )

const lostMenu = ({ rooms: { menu }, sidebarNow }: AppModel, { room }: RoomQueries) => {
  if (!menu) {
    return undefined
  }

  const page = AsyncResult.isSuccess(room) ? room.value : undefined
  const same = page?._tag === 'Opened' && page.room === menu.room

  return (
    !(same && (menu.name !== 'Paused' || roomPause(page, sidebarNow)?.paused)) &&
    Subscription.make('room-lost-menu', [menu.name, menu.room], () =>
      Stream.make(AppMessage.ChangedRoomMenu({ menu: null })),
    )
  )
}

type Facts = ReadonlyArray<Subscription.Subscription<typeof AppMessage.Type> | false | undefined>

const olderSubscription = (
  rooms: RoomPanel,
  key: string,
  page: Extract<WatchedRoom, { _tag: 'Opened' }>,
) => {
  const { older } = rooms

  if (older && older.key !== key) {
    return undefined
  }

  const { older: joined } = roomLogSource(key, page, rooms)

  return (
    joined !== older &&
    Subscription.make('room-older-deliveries', key, () =>
      Stream.make(
        joined ? AppMessage.UpdatedOlderDeliveries({ key }) : AppMessage.DroppedOlderPosts({ key }),
      ),
    )
  )
}

const replacedPost = (rooms: RoomPanel, key: string, room: RoomId) => {
  const outgoing = rooms.drafts[key]?.outgoing

  if (
    outgoing?.status !== 'Failed' ||
    outgoing.request.room === room ||
    outgoing.reason?.reason === 'Changed'
  ) {
    return
  }

  const { post } = outgoing.request

  return Subscription.make('room-post-replaced', [key, room, post], () =>
    Stream.make(AppMessage.ReplacedRoomPost({ key, post })),
  )
}

const turnedOn = (rooms: RoomPanel, key: string, page: WatchedRoom) => {
  const change = rooms.changes[key]

  return (
    change?.action._tag === 'TurnOn' &&
    !page.reconnecting &&
    Subscription.make('room-turned-on', [key, change.request], () =>
      Stream.make(AppMessage.SawRoomOn({ key, request: change.request })),
    )
  )
}

const caughtReceipts = (rooms: RoomPanel, key: string, room: RoomId, total: number) =>
  rooms.accepted[key]?.some((saved) => saved.room !== room || saved.sequence <= total) === true

const postSubscriptions = (rooms: RoomPanel, key: string, page: WatchedRoom): Facts => {
  if (page._tag === 'Off') {
    return [caughtUp(key, null)]
  }

  const { room, total, firstPage } = page
  const outgoing = rooms.drafts[key]?.outgoing
  const post = outgoing?.request.room === room ? outgoing.request.post : undefined

  const echoed = post !== undefined && savedRoomPost(rooms, { key, post }, page) !== undefined

  return [
    olderSubscription(rooms, key, page),
    turnedOn(rooms, key, page),
    replacedPost(rooms, key, room),
    echoed &&
      Subscription.make('room-echo', [key, post], () =>
        Stream.make(AppMessage.EchoedRoomPost({ key, post })),
      ),
    !page.reconnecting &&
      Subscription.make('room-connected', [key, room], () =>
        !echoed &&
        outgoing?.status === 'Failed' &&
        outgoing.request.room === room &&
        outgoing.unconfirmed &&
        provesMissing(firstPage, outgoing.since)
          ? Stream.make(AppMessage.MissedRoomPost({ key, post: outgoing.request.post }))
          : Stream.empty,
      ),
    caughtReceipts(rooms, key, room, total) && caughtUp(key, total, room),
  ]
}

export const roomSubscriptions = (model: AppModel, queries: RoomQueries): Facts => {
  const target = onScreenRoom(model)
  const key = target && roomKey(target)
  const { rooms } = model
  const { older } = rooms
  const { room } = queries
  const lost = lostThreadAnswer(model, queries)

  return [
    lost &&
      Subscription.make('lost-thread-answer', [lost.thread, lost.toolCallId], () =>
        Stream.make(
          AppMessage.LostThreadAnswer({ thread: lost.thread, toolCallId: lost.toolCallId }),
        ),
      ),
    activeRoomResends(model, queries) !== rooms.resends &&
      Subscription.make('expired-room-resends', Stream.make(AppMessage.ExpiredRoomResends())),
    lostQuestion(model, queries),
    lostMenu(model, queries),
    target !== null && firstQuestion(model, queries, target),
    older !== null &&
      older.key !== key &&
      Subscription.make('room-dropped-older', older.key, (key) =>
        Stream.make(AppMessage.DroppedOlderPosts({ key })),
      ),
    ...Object.keys(rooms.accepted)
      .filter((saved) => saved !== key)
      .map((saved) => caughtUp(saved, null)),
    ...(key !== null && AsyncResult.isSuccess(room)
      ? postSubscriptions(rooms, key, room.value)
      : []),
  ]
}
