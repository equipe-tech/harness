import type { ThreadId } from '@harness/contracts/ids'
import type { RoomSummary } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import type { Html } from 'effect/ui/html'

import { channelBoard } from '../channel-attention.ts'
import { channelNeed, unlistedChannels, unlistedReason } from '../sidebar-channels.ts'
import type { sidebarLists } from '../sidebar-order.ts'
import { channelRow } from './ChannelRow.ts'
import { roomEntry } from './RoomOpener.ts'

export type ChannelState = {
  readonly roomOrigin?: string | null
  readonly shownChannel?: string | null
}

type Sections = ReadonlyArray<{ readonly threads: ReadonlyArray<ThreadSummary> }>

type Channels<M> = {
  readonly rooms: Workspace['rooms']
  readonly lists: ReturnType<typeof sidebarLists>
  readonly sections: Sections
  readonly state: ChannelState
  readonly opened: ((room: RoomSummary) => M) | undefined
}

const listedThreads = (sections: Sections): ReadonlySet<ThreadId> =>
  new Set(sections.flatMap(({ threads }) => threads.map(({ id }) => id)))

export const groupChannels = <M>(
  h: Html.H<M>,
  { rooms, lists, sections, state, opened }: Channels<M>,
) => {
  const listed = listedThreads(sections)

  return (target: RoomSummary, name: string, projectName?: string) => {
    const entry = roomEntry(rooms, target)

    if (!entry || !opened) {
      return {}
    }

    const origin = state.roomOrigin === entry.key
    const room = { ...entry, open: opened(target), origin }
    const board = channelBoard(rooms, target)

    if (!board) {
      return { room }
    }

    const reason = unlistedReason(board, listed)
    const pressed = state.shownChannel === entry.key

    return {
      room,
      channel: { need: channelNeed(board, lists) },
      lead: {
        key: `channel:${entry.key}`,
        detailed: reason !== undefined,
        view: () =>
          channelRow(h, { group: name, reason, pressed, origin, open: room.open }, projectName),
      },
    }
  }
}

export const waitingChannels = <M>(h: Html.H<M>, channels: Channels<M>) => {
  const { lists, rooms, sections } = channels
  const channelOf = groupChannels(h, channels)

  return unlistedChannels(lists, rooms, listedThreads(sections)).flatMap(
    ({ target, name, projectName }) => channelOf(target, name, projectName).lead ?? [],
  )
}
