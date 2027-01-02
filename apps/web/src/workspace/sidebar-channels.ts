import type { BoardChannel } from '@harness/contracts/board-view'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Order } from 'effect'

import { channelBoard, urgentReason } from './channel-attention.ts'
import type { ChannelReason } from './channel-attention.ts'
import { groupKey } from './sidebar-order.ts'
import type { sidebarLists } from './sidebar-order.ts'

type Lists = Pick<ReturnType<typeof sidebarLists>, 'live' | 'completed' | 'snoozed'>

export type ChannelNeed = {
  readonly reason: ChannelReason
  readonly thread: ThreadSummary | undefined
}

export const channelHomes = (
  { live, completed, snoozed }: Lists,
  rooms: Workspace['rooms'],
): ReadonlyArray<ThreadSummary> => {
  if (!rooms?.some(({ board }) => board)) {
    return []
  }

  const listed = new Set(
    live.flatMap(({ project, group }) => (group ? [groupKey(project, group.id)] : [])),
  )

  const homes: Array<ThreadSummary> = []

  for (const thread of [...completed, ...snoozed]) {
    const { project, group } = thread
    const key = group && groupKey(project, group.id)

    if (key && !listed.has(key) && channelBoard(rooms, { project, group: group.id })) {
      listed.add(key)

      homes.push(thread)
    }
  }

  return homes
}

export const channelNeed = (
  { attention }: BoardChannel,
  { live, completed, snoozed }: Lists,
): ChannelNeed | undefined => {
  const reason = urgentReason(attention)

  if (!reason) {
    return undefined
  }

  const ids = new Set(attention.flatMap((item) => (item.reason === reason ? [item.thread] : [])))

  return { reason, thread: [...live, ...completed, ...snoozed].find(({ id }) => ids.has(id)) }
}

export const unlistedReason = (
  { attention }: BoardChannel,
  listed: ReadonlySet<ThreadId>,
): ChannelReason | undefined =>
  urgentReason(attention.filter(({ thread }) => !thread || !listed.has(thread)))

export const unlistedChannels = (
  { live, completed, snoozed }: Lists,
  rooms: Workspace['rooms'],
  listed: ReadonlySet<ThreadId>,
) => {
  const marked = new Set(
    rooms?.flatMap(({ project, group, board }) =>
      board && unlistedReason(board, listed) ? [groupKey(project, group)] : [],
    ),
  )

  if (marked.size === 0) {
    return []
  }

  return [...live, ...completed, ...snoozed]
    .flatMap(({ project, projectName, group }) =>
      group && marked.delete(groupKey(project, group.id))
        ? [{ target: { project, group: group.id }, name: group.name, projectName }]
        : [],
    )
    .sort(
      (left, right) =>
        Order.String(left.name, right.name) ||
        Order.String(left.target.project, right.target.project) ||
        Order.String(left.target.group, right.target.group),
    )
}
