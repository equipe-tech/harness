import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { threadStatus, threadStatusLabel } from '#components/ThreadStatus'

import { statusGroups } from '../sidebar-order.ts'
import type { waitingChannels } from './SidebarChannels.ts'
import { sidebarList } from './SidebarList.ts'
import type { shelfGroups } from './SidebarShelves.ts'
import type { ThreadRowActions } from './ThreadRow.ts'

export const statusList = <M>(
  h: Html.H<M>,
  threads: ReadonlyArray<ThreadSummary>,
  state: Parameters<typeof sidebarList<M>>[2],
  actions: ThreadRowActions<M>,
  shelves: ReturnType<typeof shelfGroups<M>>,
  channels: ReturnType<typeof waitingChannels<M>>,
): View.Input<M> => {
  const statuses = statusGroups(threads)

  const marked: typeof statuses =
    channels.length > 0 && statuses[0]?.status !== 'Waiting'
      ? [{ status: 'Waiting', threads: [] }, ...statuses]
      : statuses

  const groups = marked.map(({ status, threads: members }) => ({
    key: status,
    threads: members,
    leads: status === 'Waiting' ? channels : [],
    heading: () =>
      h.h2
        .class('activity-heading')
        .children(
          threadStatus(h, status),
          h.span(threadStatusLabel[status]),
          members.length > 0 && h.span.class('sidebar-count').children(String(members.length)),
        ),
  }))

  return [
    statuses.length === 0 && h.p.class('search-empty').children('No active threads.'),
    groups.length + shelves.length > 0 &&
      sidebarList(h, { kind: 'activity', groups: [...groups, ...shelves] }, state, actions),
  ]
}
