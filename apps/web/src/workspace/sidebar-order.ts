import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import type { ArchiveChange } from './components/ThreadArchive.ts'
import { isArchived, isWorker, pinnedFirst } from './thread-summary.ts'

export const ThreadStep = Schema.Literals(['Previous', 'Next'])

type ThreadStep = typeof ThreadStep.Type

type SidebarOrderState = {
  readonly view: 'Threads' | 'Activity' | 'Archived'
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

export const sidebarLists = ({ threads }: Workspace, archives: SidebarOrderState['archives']) => {
  const live: Array<ThreadSummary> = []
  const archived: Array<ThreadSummary> = []

  for (const thread of threads) {
    if (isWorker(thread)) {
      continue
    }

    if (isArchived(thread, archives?.[thread.id])) {
      if (isArchived(thread)) {
        archived.push(thread)
      }
    } else if (isArchived(thread)) {
      const { archivedAt: _, ...restored } = thread

      live.push(restored)
    } else {
      live.push(thread)
    }
  }

  return {
    live,
    archived: archived.sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0)),
  }
}

type Section = {
  readonly key: string
  readonly name: string
  readonly count: number
  readonly collapsed: boolean
  readonly subgroup: boolean
  readonly threads: ReadonlyArray<ThreadSummary>
}

const groupKey = (project: string, id: string) => JSON.stringify([project, id])

const threadGroup = (
  project: string,
  id: string,
  rows: ReadonlyArray<ThreadSummary>,
  hidden: ReadonlySet<string>,
): Section => {
  const key = groupKey(project, id)
  const collapsed = hidden.has(key)

  return {
    key,
    name: rows[0]?.group?.name ?? id,
    count: rows.length,
    collapsed,
    subgroup: true,
    threads: collapsed ? [] : rows.filter((thread) => thread.pinnedAt === undefined),
  }
}

export const projectGroups = (
  threads: ReadonlyArray<ThreadSummary>,
  preview: boolean,
  collapsed: ReadonlyArray<string>,
) => {
  const sections: Array<Section> = []
  const hidden = new Set(collapsed)

  for (const [project, members] of Map.groupBy(threads, (thread) => thread.project)) {
    const closed = hidden.has(project) !== (preview && project === 'atlas-api')
    const ordered = closed ? [] : pinnedFirst(members)
    const groups = Map.groupBy(ordered, (thread) => thread.group?.id)

    sections.push({
      key: project,
      name: members[0]?.projectName ?? project,
      count: members.length,
      collapsed: closed,
      subgroup: false,
      threads: ordered.filter(
        (thread) =>
          thread.group === undefined ||
          (thread.pinnedAt !== undefined && !hidden.has(groupKey(project, thread.group.id))),
      ),
    })

    for (const [id, rows] of groups) {
      if (id !== undefined) {
        sections.push(threadGroup(project, id, rows, hidden))
      }
    }
  }

  return sections
}

export const statusGroups = (threads: ReadonlyArray<ThreadSummary>) => {
  const groups = Map.groupBy(threads, (thread) => thread.status)

  return statuses.flatMap((status) => {
    const members = groups.get(status) ?? []

    return members.length === 0 ? [] : [{ status, threads: members }]
  })
}

export const searchMatches = (threads: ReadonlyArray<ThreadSummary>, value: string) => {
  const query = value.trim().toLowerCase()

  return threads.filter((thread) =>
    `${thread.title} ${thread.projectName} ${thread.group?.name ?? ''}`
      .toLowerCase()
      .includes(query),
  )
}

export const sidebarOrder = (workspace: Workspace, state: SidebarOrderState) => {
  const { live, archived } = sidebarLists(workspace, state.archives)

  if (state.search !== null) {
    return searchMatches(live, state.search)
  }

  switch (state.view) {
    case 'Threads':
      return projectGroups(live, workspace.preview, state.collapsed).flatMap(
        (group) => group.threads,
      )
    case 'Activity':
      return statusGroups(live).flatMap((group) => group.threads)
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
