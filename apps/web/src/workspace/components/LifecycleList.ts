import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Array as Arr } from 'effect'
import type { Html } from 'effect/ui/html'

import { lifecycleOrder } from '../sidebar-order.ts'
import type { sidebarLists } from '../sidebar-order.ts'
import { sidebarList } from './SidebarList.ts'
import type { ListState } from './SidebarList.ts'
import type { ThreadRowActions } from './ThreadRow.ts'

const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })
const wakeTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' })

const label = ({ lifecycle }: ThreadSummary) => {
  if (lifecycle?.state === 'Completed') {
    const day = date.format(lifecycle.at)

    return lifecycle.reason ? `${day} · ${lifecycle.reason}` : day
  }

  return lifecycle?.until === undefined ? 'Indefinite' : `Until ${wakeTime.format(lifecycle.until)}`
}

const sameSection = (left: ThreadSummary, right: ThreadSummary) => {
  const a = left.lifecycle
  const b = right.lifecycle

  if (a?.state === 'Completed' && b?.state === 'Completed') {
    return a.reason === b.reason && new Date(a.at).toDateString() === new Date(b.at).toDateString()
  }

  return a?.until === b?.until
}

export const lifecycleList = <M>(
  h: Html.H<M>,
  lists: ReturnType<typeof sidebarLists>,
  view: 'Completed' | 'Snoozed',
  state: ListState,
  actions: ThreadRowActions<M>,
) => {
  const ordered = lifecycleOrder(lists, view)

  if (!Arr.isReadonlyArrayNonEmpty(ordered)) {
    return h.p.class('search-empty').children(`No ${view.toLowerCase()} threads.`)
  }

  const groups = Arr.groupWith(ordered, sameSection).map((threads) => ({
    key: `${view}:${threads[0].id}`,
    threads,
    heading: () => h.h2.class('activity-heading', 'lifecycle-label').children(label(threads[0])),
  }))

  return sidebarList(h, { kind: 'activity', groups }, state, actions)
}
