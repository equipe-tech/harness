import { Order } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import type { Query } from 'effect/ui'

import type { AppScope } from './app-sheet.ts'
import { GetInboxPreviews } from './queries/GetInboxPreviews.ts'
import { GetMemberQuestion } from './queries/GetMemberQuestion.ts'
import { WatchBoard } from './queries/WatchBoard.ts'
import { WatchRoom } from './queries/WatchRoom.ts'
import { WatchRunningCommands } from './queries/WatchRunningCommands.ts'
import { boardTarget } from './workspace/board-state.ts'
import { channelBoard } from './workspace/channel-attention.ts'
import { roomMembers } from './workspace/room-members.ts'
import { onScreenChannel, onScreenRoom, openRoomQuestion, roomKey } from './workspace/room-panel.ts'
import { idleTeam } from './workspace/team-stop.ts'

const visible = ({ model, queries: { workspace } }: AppScope) =>
  AsyncResult.isSuccess(workspace) && workspace.value.rooms !== undefined
    ? (onScreenRoom(model) ?? undefined)
    : undefined

const previews = (scope: AppScope) => {
  const room = visible(scope)
  const { workspace } = scope.queries

  if (!room || !AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const keys = roomMembers(workspace.value.threads, room, scope.model.archives)
    .flatMap(({ id, status, alert }) =>
      status === 'Waiting' && alert?.kind === 'Waiting'
        ? [{ id, kind: alert.kind, sequence: alert.sequence }]
        : [],
    )
    .sort((left, right) => Order.String(left.id, right.id))

  return keys.length > 0 ? { keys } : undefined
}

const memberQuestion = (scope: AppScope) => {
  const { question } = scope.model.rooms
  const { workspace } = scope.queries

  if (typeof question === 'string' || !visible(scope) || !AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const member = workspace.value.threads.find(({ id }) => id === question.thread)

  return member && openRoomQuestion(scope.model, member) ? question : undefined
}

export const watchedBoard = ({
  model,
  queries: { workspace },
}: {
  readonly model: AppScope['model']
  readonly queries: Pick<AppScope['queries'], 'workspace'>
}) => (AsyncResult.isSuccess(workspace) ? boardTarget(model, workspace.value.rooms) : undefined)

const idleMembers = ({ model, queries: { workspace } }: AppScope) => {
  const target = onScreenChannel(model)

  if (!target || !AsyncResult.isSuccess(workspace)) {
    return undefined
  }

  const { rooms, threads } = workspace.value
  const members = roomMembers(threads, target, model.archives)

  return channelBoard(rooms, target) &&
    members.length > 0 &&
    idleTeam(members, model.rooms.teamStops[roomKey(target)])
    ? { threads: members.map(({ id }) => id).sort(Order.String) }
    : undefined
}

const live = {
  dropPrevious: true,
  restore: false,
} satisfies { dropPrevious: true; restore: false }

export const roomQueries = {
  room: { query: WatchRoom, ...live, args: visible },
  board: { query: WatchBoard, restore: false as const, args: watchedBoard },
  runningCommands: { query: WatchRunningCommands, ...live, args: idleMembers },
  roomPreviews: { query: GetInboxPreviews, ...live, args: previews },
  memberQuestion: { query: GetMemberQuestion, ...live, args: memberQuestion },
}

export type RoomQueries = AppScope['queries'] & {
  readonly [K in keyof typeof roomQueries]: Query.Result<(typeof roomQueries)[K]['query']>
}
