import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'

import { adjacentThread, sidebarOrder } from './sidebar-order.ts'

const thread = (
  id: string,
  project: string,
  status: ThreadSummary['status'],
  extra: Partial<ThreadSummary> = {},
): ThreadSummary => ({
  id: ThreadId.make(id),
  project: `/work/${project}`,
  projectName: project,
  title: `Task ${id}`,
  provider: 'Codex',
  status,
  lastActivityAt: null,
  ...extra,
})

const workspace: Workspace = {
  preview: false,
  threads: [
    thread('a1', 'alpha', 'Idle'),
    thread('a2', 'alpha', 'Running', { pinnedAt: 5 }),
    thread('w1', 'alpha', 'Waiting', { coordinator: ThreadId.make('a1') }),
    thread('b1', 'beta', 'Waiting'),
    thread('c1', 'gamma', 'Done'),
    thread('z1', 'alpha', 'Idle', { archivedAt: 10 }),
    thread('z2', 'beta', 'Idle', { archivedAt: 20 }),
  ],
}

const ids = (threads: ReadonlyArray<ThreadSummary>) => threads.map(({ id }): string => id)

const threads = { view: 'Threads' as const, collapsed: ['/work/beta'], search: null }

test('orders the shown coordinators like the sidebar in each view', () => {
  expect([
    ids(sidebarOrder(workspace, threads)),
    ids(sidebarOrder(workspace, { ...threads, view: 'Activity' })),
    ids(sidebarOrder(workspace, { ...threads, view: 'Archived' })),
    ids(sidebarOrder(workspace, { ...threads, view: 'Archived', search: 'beta' })),
  ]).toEqual([['a2', 'a1', 'c1'], ['b1', 'a2', 'c1', 'a1'], ['z2', 'z1'], ['b1']])
})

test('steps through the order without wrapping and starts at an end from a hidden thread', () => {
  const order = sidebarOrder(workspace, threads)

  const step = (id: string | null, direction: 'Previous' | 'Next'): string | undefined =>
    adjacentThread(order, id === null ? null : ThreadId.make(id), direction)

  expect([
    step('a2', 'Next'),
    step('a1', 'Next'),
    step('c1', 'Next'),
    step('a1', 'Previous'),
    step('a2', 'Previous'),
    step('b1', 'Next'),
    step(null, 'Previous'),
  ]).toEqual(['a1', 'c1', undefined, 'a2', undefined, 'a2', 'c1'])
})
