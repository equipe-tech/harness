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

    const target = archives?.[thread.id]?.target

    if (isArchived(thread) && target === 'Active') {
      const { archivedAt: _, ...restored } = thread

      live.push(restored)
    } else if (isArchived(thread)) {
      archived.push(thread)
    } else if (target !== 'Archived') {
      live.push(thread)
    }
  }

  return {
    live,
    archived: archived.sort((left, right) => (right.archivedAt ?? 0) - (left.archivedAt ?? 0)),
  }
}

export const projectGroups = (
  threads: ReadonlyArray<ThreadSummary>,
  preview: boolean,
  collapsed: ReadonlyArray<string>,
) =>
  Array.from(
    Map.groupBy(threads, (thread) => thread.project),
    ([project, members]) => ({
      project,
      threads: pinnedFirst(members),
      collapsed: collapsed.includes(project) !== (preview && project === 'atlas-api'),
    }),
  )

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
    `${thread.title} ${thread.projectName}`.toLowerCase().includes(query),
  )
}

export const sidebarOrder = (workspace: Workspace, state: SidebarOrderState) => {
  const { live, archived } = sidebarLists(workspace, state.archives)

  if (state.search !== null) {
    return searchMatches(live, state.search)
  }

  switch (state.view) {
    case 'Threads':
      return projectGroups(live, workspace.preview, state.collapsed).flatMap((group) =>
        group.collapsed ? [] : group.threads,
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
