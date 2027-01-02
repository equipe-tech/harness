import type { ThreadAlertPreview, ThreadSummary } from '@harness/contracts/workspace-rpc'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { threadStatusLabel } from '#components/ThreadStatus'

import { inboxText } from '../inbox-text.ts'
import { statusGroups } from '../sidebar-order.ts'
import { sidebarList } from './SidebarList.ts'
import type { ThreadRowActions } from './ThreadRow.ts'

export const inboxHeading = (status: ThreadSummary['status']) => {
  switch (status) {
    case 'Waiting':
      return 'Needs you'
    case 'Done':
      return 'Finished'
    default:
      return threadStatusLabel[status]
  }
}

export const inboxQueue = <M>(
  h: Html.H<M>,
  queue: ReadonlyArray<ThreadSummary>,
  previews: ReadonlyArray<ThreadAlertPreview>,
  state: Parameters<typeof sidebarList<M>>[2],
  actions: ThreadRowActions<M>,
  elsewhere: boolean,
): View.Input<M> => {
  if (queue.length === 0) {
    return !elsewhere && h.p.class('search-empty').children('All caught up.')
  }

  const inboxTexts = Object.fromEntries(
    queue.map((thread) => [thread.id, inboxText(thread, previews)]),
  )

  return sidebarList(
    h,
    {
      kind: 'activity',
      groups: statusGroups(queue).map(({ status, threads }) => ({
        key: status,
        threads,
        heading: () => h.h2.class('activity-heading').children(inboxHeading(status)),
      })),
    },
    { ...state, inboxTexts },
    actions,
  )
}
