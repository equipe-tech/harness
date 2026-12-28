import { GroupThreads } from '@harness/contracts/coordination'
import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

import { hasParent, isArchived } from './thread-summary.ts'

export const SidebarSelection = Schema.Struct({
  project: GroupThreads.fields.project,
  expectedMemberships: Schema.requiredKey(GroupThreads.fields.expectedMemberships),
  anchor: ThreadId,
})

export type SidebarSelection = typeof SidebarSelection.Type

export const selectableThread = (thread: ThreadSummary) =>
  !thread.starting && !isArchived(thread) && !hasParent(thread)

const observed = (thread: ThreadSummary) => ({ thread: thread.id, group: thread.group?.id ?? null })

const toggle = (selection: SidebarSelection, target: ThreadSummary): SidebarSelection | null => {
  const { expectedMemberships, anchor } = selection
  const remaining = expectedMemberships.filter(({ thread }) => thread !== target.id)

  if (remaining.length === expectedMemberships.length) {
    return {
      project: selection.project,
      expectedMemberships: [...expectedMemberships, observed(target)],
      anchor: target.id,
    }
  }

  const last = remaining.at(-1)

  return last
    ? {
        project: selection.project,
        expectedMemberships: remaining,
        anchor: anchor === target.id ? last.thread : anchor,
      }
    : null
}

const range = (
  threads: ReadonlyArray<ThreadSummary>,
  selection: SidebarSelection,
  target: ThreadSummary,
): SidebarSelection => {
  const { project, anchor, expectedMemberships } = selection
  const rows = threads.filter((thread) => thread.project === project && selectableThread(thread))
  const start = rows.findIndex((row) => row.id === anchor)
  const end = rows.findIndex((row) => row.id === target.id)
  const saved = new Map(expectedMemberships.map((entry) => [entry.thread, entry]))
  const span = start < 0 ? [target] : rows.slice(Math.min(start, end), Math.max(start, end) + 1)

  return {
    project,
    expectedMemberships: span.map((row) => saved.get(row.id) ?? observed(row)),
    anchor: start < 0 ? target.id : anchor,
  }
}

export const pickSelection = (
  threads: ReadonlyArray<ThreadSummary>,
  selection: SidebarSelection | null,
  id: ThreadId,
  mode: 'Toggle' | 'Range',
): SidebarSelection | null => {
  const target = threads.find((thread) => thread.id === id)

  if (!target || !selectableThread(target)) {
    return selection
  }

  if (!selection) {
    return { project: target.project, expectedMemberships: [observed(target)], anchor: id }
  }

  if (selection.project !== target.project) {
    return selection
  }

  return mode === 'Range' ? range(threads, selection, target) : toggle(selection, target)
}
