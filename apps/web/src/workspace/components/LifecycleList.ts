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

const sectionOf = ({ lifecycle }: ThreadSummary) =>
  lifecycle?.state === 'Completed'
    ? `Completed:${new Date(lifecycle.at).toDateString()}:${lifecycle.reason}`
    : `Snoozed:${lifecycle?.until}`

export const lifecycleSections = (ordered: Arr.NonEmptyReadonlyArray<ThreadSummary>) => {
  const sections = Arr.groupWith(ordered, (left, right) => sectionOf(left) === sectionOf(right))
  const names = sections.map(([first]) => sectionOf(first))

  return sections.map((threads, index) => {
    const name = sectionOf(threads[0])
    const older = names.slice(index + 1).filter((other) => other === name)

    return { key: `${name}:${older.length}`, threads }
  })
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

  const groups = lifecycleSections(ordered).map(({ key, threads }) => ({
    key,
    threads,
    heading: () => h.h2.class('activity-heading', 'lifecycle-label').children(label(threads[0])),
  }))

  return sidebarList(h, { kind: 'activity', groups }, state, actions)
}
