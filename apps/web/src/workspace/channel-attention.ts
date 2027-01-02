import type { BoardChannel } from '@harness/contracts/board-view'
import type { ThreadId } from '@harness/contracts/ids'
import type { RoomSummary } from '@harness/contracts/room'
import type { Workspace } from '@harness/contracts/workspace-rpc'
import { Function } from 'effect'

import { roomKey } from './room-panel.ts'

type Attention = BoardChannel['attention'][number]

export type ChannelReason = Attention['reason']

export type ChannelRowView<M> = {
  readonly group: string
  readonly reason: ChannelReason | undefined
  readonly pressed: boolean
  readonly origin: boolean
  readonly open: M
}

const boards = Function.memoize(
  (rooms: NonNullable<Workspace['rooms']>) =>
    new Map(rooms.flatMap((room) => (room.board ? [[roomKey(room), room.board]] : []))),
)

export const channelBoard = (
  rooms: Workspace['rooms'],
  target: RoomSummary,
): BoardChannel | undefined => rooms && boards(rooms).get(roomKey(target))

export const urgentReason = (attention: ReadonlyArray<Attention>): ChannelReason | undefined =>
  (attention.find(({ reason }) => reason === 'Reviewer') ?? attention[0])?.reason

const owners = Function.memoize(
  (rooms: NonNullable<Workspace['rooms']>): ReadonlySet<ThreadId> =>
    new Set(
      rooms.flatMap(({ board }) => board?.attention.flatMap(({ thread }) => thread ?? []) ?? []),
    ),
)

const nobody: ReadonlySet<ThreadId> = new Set()

export const stoppedOwners = (rooms: Workspace['rooms']) => (rooms ? owners(rooms) : nobody)

export const reasonLabel: Record<ChannelReason, string> = {
  Reviewer: 'Needs a reviewer',
  Stopped: 'Has a stopped task',
}
