import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Array as Arr, Order, Schema } from 'effect'

import type { ArchiveChange } from './components/ThreadArchive.ts'
import type { AttentionStep, KeptResult } from './inbox.ts'
import { selectableThread } from './sidebar-selection.ts'
import { completedPage, SidebarShelf } from './sidebar-views.ts'
import type { SidebarView } from './sidebar-views.ts'
import { hasParent, isArchived, needsAttention, pinnedFirst } from './thread-summary.ts'

export const ThreadStep = Schema.Literals(['Previous', 'Next'])

type ThreadStep = typeof ThreadStep.Type

type ShelfState = {
  readonly selected?: ThreadId | null
  readonly openShelves?: ReadonlyArray<SidebarShelf>
  readonly completedShown?: number
}

type SidebarOrderState = ShelfState & {
  readonly view: SidebarView
  readonly keptResult?: KeptResult | null
  readonly collapsed: ReadonlyArray<string>
  readonly search: string | null
  readonly archives?: Readonly<Record<string, ArchiveChange>>
}

const statuses: ReadonlyArray<ThreadSummary['status']> = [
  'Waiting',
  'Running',
  'Failed',
  'Done',
  'Idle',
]

export const inboxCount = (threads: ReadonlyArray<ThreadSummary>, seen: ThreadId | null) =>
  Arr.countBy(
    threads,
    (thread) => needsAttention(thread) && (thread.status === 'Waiting' || thread.id !== seen),
  )

export const keepResult = (
  thread: ThreadSummary | undefined,
  current: KeptResult | null,
  id: ThreadId | null,
): KeptResult | null => {
  if (
    thread &&
    needsAttention(thread) &&
    (thread.status === 'Done' || thread.status === 'Failed')
  ) {
    const { status, alert } = thread

    return { id: thread.id, status, ...(alert !== undefined && { alert }) }
  }

  return current?.id === id ? current : null
}

const holdsResult = (thread: ThreadSummary, { id, status, alert }: KeptResult) =>
  thread.id === id &&
  (thread.status === 'Idle' || thread.status === status) &&
  thread.alert?.kind === alert?.kind &&
  thread.alert?.sequence === alert?.sequence

const queued = (thread: ThreadSummary, kept: KeptResult | null) => {
  if (needsAttention(thread)) {
    return [thread]
  }

  return kept && holdsResult(thread, kept) ? [{ ...thread, status: kept.status }] : []
}

export const attentionQueue = (
  threads: ReadonlyArray<ThreadSummary>,
  kept: KeptResult | null = null,
) =>
  threads
    .flatMap((thread): ReadonlyArray<ThreadSummary> => queued(thread, kept))
    .sort(
      (left, right) =>
        statuses.indexOf(left.status) - statuses.indexOf(right.status) ||
        (left.lastActivityAt ?? 0) - (right.lastActivityAt ?? 0) ||
        Order.String(left.id, right.id),
    )

const restored = (thread: ThreadSummary) => {
  if (!isArchived(thread)) {
    return thread
  }

  const { archivedAt: _, ...row } = thread

  return row
}

const lastArchived = (left: ThreadSummary, right: ThreadSummary) =>
  (right.archivedAt ?? 0) - (left.archivedAt ?? 0) ||
  Order.String(left.project, right.project) ||
  Order.String(left.id, right.id)

const addLive = (live: Array<ThreadSummary>, row: ThreadSummary, returning: boolean) => {
  if (returning) {
    live.unshift(row)
  } else {
    live.push(row)
  }
}

export const sidebarLists = ({ threads }: Workspace, archives: SidebarOrderState['archives']) => {
  const live: Array<ThreadSummary> = []
  const completed: Array<ThreadSummary> = []
  const snoozed: Array<ThreadSummary> = []
  const archived: Array<ThreadSummary> = []

  for (const thread of threads) {
    if (hasParent(thread)) {
      continue
    }

    if (isArchived(thread, archives?.[thread.id])) {
      if (isArchived(thread)) {
        archived.push(thread)
      }

      continue
    }

    const row = restored(thread)

    if (row.lifecycle?.state === 'Completed') {
      completed.push(row)
    } else if (row.lifecycle?.state === 'Snoozed') {
      snoozed.push(row)
    } else {
      addLive(live, row, row !== thread)
    }
  }

  return {
    live,
    completed,
    snoozed,
    archived: archived.sort(lastArchived),
  }
}

type Lists = ReturnType<typeof sidebarLists>

const latest = (left: ThreadSummary, right: ThreadSummary) =>
  (right.lifecycle?.at ?? 0) - (left.lifecycle?.at ?? 0) || Order.String(left.id, right.id)

const wake = (row: ThreadSummary) => row.lifecycle?.until ?? Number.MAX_SAFE_INTEGER

const shelfOrder = ({ completed, snoozed }: Lists, shelf: SidebarShelf) =>
  shelf === 'Completed'
    ? completed.toSorted(latest)
    : snoozed.toSorted((left, right) => wake(left) - wake(right) || latest(left, right))

export const sidebarShelves = (
  lists: Lists,
  { openShelves = [], completedShown = completedPage, selected = null }: ShelfState,
) =>
  SidebarShelf.literals.flatMap((name) => {
    const rows = shelfOrder(lists, name)
    const open = openShelves.includes(name)
    const limit = !open ? 0 : name === 'Completed' ? completedShown : rows.length
    const threads = rows.filter((row, index) => index < limit || row.id === selected)

    return rows.length === 0
      ? []
      : [
          {
            name,
            open,
            threads,
            count: rows.length,
            running: rows.some((row) => row.status === 'Running'),
            remaining: open ? rows.length - threads.length : 0,
          },
        ]
  })

type Section = {
  readonly key: string
  readonly project: string
  readonly groupId: string | null
  readonly members: ReadonlyArray<ThreadSummary>
  readonly name: string
  readonly count: number
  readonly collapsed: boolean
  readonly threads: ReadonlyArray<ThreadSummary>
}

const groupKey = (project: string, id: string) => JSON.stringify([project, id])

export const startableGroups = ({ live, completed, snoozed }: Lists): ReadonlySet<string> => {
  const keys = new Set<string>()

  for (const rows of [live, completed, snoozed]) {
    for (const row of rows) {
      if (row.group && selectableThread(row)) {
        keys.add(groupKey(row.project, row.group.id))
      }
    }
  }

  return keys
}

const threadGroup = (
  project: string,
  id: string,
  rows: ReadonlyArray<ThreadSummary>,
  hidden: ReadonlySet<string>,
  selected: ThreadId | null,
): Section => {
  const key = groupKey(project, id)
  const collapsed = hidden.has(key)

  return {
    key,
    project,
    groupId: id,
    members: rows,
    name: rows[0]?.group?.name ?? id,
    count: rows.length,
    collapsed,
    threads: rows.filter(
      (thread) => thread.pinnedAt === undefined && (!collapsed || thread.id === selected),
    ),
  }
}

export const projectGroups = (
  threads: ReadonlyArray<ThreadSummary>,
  preview: boolean,
  collapsed: ReadonlyArray<string>,
  selected: ThreadId | null = null,
) => {
  const sections: Array<Section> = []
  const hidden = new Set(collapsed)

  const projects = [...Map.groupBy(threads, (thread) => thread.project)]

  if (!preview) {
    projects.sort(([left], [right]) => Order.String(left, right))
  }

  for (const [project, members] of projects) {
    const closed = hidden.has(project) !== (preview && project === 'atlas-api')
    const ordered = closed ? [] : pinnedFirst(members)
    const groups = Map.groupBy(ordered, (thread) => thread.group?.id)

    sections.push({
      key: project,
      project,
      groupId: null,
      members,
      name: members[0]?.projectName ?? project,
      count: members.length,
      collapsed: closed,
      threads: ordered.filter(
        (thread) =>
          thread.group === undefined ||
          (thread.pinnedAt !== undefined &&
            (thread.id === selected || !hidden.has(groupKey(project, thread.group.id)))),
      ),
    })

    const subgroups: Array<Section> = []

    for (const [id, rows] of groups) {
      if (id !== undefined) {
        subgroups.push(threadGroup(project, id, rows, hidden, selected))
      }
    }

    sections.push(
      ...subgroups.sort(
        (left, right) => Order.String(left.name, right.name) || Order.String(left.key, right.key),
      ),
    )
  }

  return sections
}

export const statusGroups = (threads: ReadonlyArray<ThreadSummary>) => {
  const groups = Map.groupBy(threads, (thread) => thread.status)

  return statuses.flatMap((status) => {
    const members = groups.get(status) ?? []

    return members.length > 0 ? [{ status, threads: members }] : []
  })
}

export const searchGroups = ({ live, completed, snoozed }: Lists, value: string) => {
  const query = value.trim().toLowerCase()

  const matches = (thread: ThreadSummary) =>
    `${thread.title} ${thread.projectName} ${thread.group?.name ?? ''}`
      .toLowerCase()
      .includes(query)

  return [
    { key: 'Threads', threads: live.filter(matches) },
    { key: 'Completed', threads: completed.filter(matches) },
    { key: 'Snoozed', threads: snoozed.filter(matches) },
  ].filter((group) => group.threads.length > 0)
}

export const sidebarSelected = (
  {
    inboxOpen,
    composing,
    selected,
  }: {
    readonly inboxOpen: boolean
    readonly composing: boolean
    readonly selected: ThreadId | null
  },
  preview: boolean,
) => (inboxOpen || (composing && !preview) ? null : selected)

export const sidebarOrder = (workspace: Workspace, state: SidebarOrderState) => {
  const lists = sidebarLists(workspace, state.archives)
  const { live, archived } = lists

  if (state.search !== null) {
    return searchGroups(lists, state.search).flatMap((group) => group.threads)
  }

  const shelved = () => sidebarShelves(lists, state).flatMap((shelf) => shelf.threads)

  switch (state.view) {
    case 'Threads':
      return [
        ...projectGroups(live, workspace.preview, state.collapsed, state.selected).flatMap(
          (group) => group.threads,
        ),
        ...shelved(),
      ]
    case 'Inbox':
      return attentionQueue(live, state.keptResult)
    case 'Activity':
      return [...statusGroups(live).flatMap((group) => group.threads), ...shelved()]
    case 'Archived':
      return archived
  }
}

export const adjacentThread = (
  threads: ReadonlyArray<ThreadSummary>,
  selected: ThreadId | null,
  step: ThreadStep,
) => {
  const index = threads.findIndex((thread) => thread.id === selected)

  if (index === -1) {
    return (step === 'Next' ? threads[0] : threads.at(-1))?.id
  }

  return threads[step === 'Next' ? index + 1 : index - 1]?.id
}

export const attentionTarget = (
  queue: ReadonlyArray<ThreadSummary>,
  selected: ThreadId | null,
  step: AttentionStep,
) => {
  const status = step === 'Waiting' ? 'Waiting' : step === 'Unread' ? 'Done' : undefined
  const threads = status ? queue.filter((thread) => thread.status === status) : queue
  const direction = step === 'Previous' ? 'Previous' : 'Next'
  const edge = direction === 'Next' ? threads[0] : threads.at(-1)
  const id = adjacentThread(threads, selected, direction) ?? edge?.id

  return id === selected ? undefined : id
}
