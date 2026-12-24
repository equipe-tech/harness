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

test('keeps groups together and scopes collapse to the project and group ID, not the name', () => {
  const group = { id: 'api', name: 'Release' }

  const grouped = {
    preview: false,
    threads: [
      thread('a', 'one', 'Idle', { group }),
      thread('b', 'one', 'Idle', { group: { ...group, id: 'ui' } }),
      thread('c', 'one', 'Idle', { group, pinnedAt: 10 }),
      thread('d', 'two', 'Idle', { group }),
    ],
  }

  const folded = { ...threads, collapsed: ['["/work/one","api"]'] }

  expect(ids(sidebarOrder(grouped, threads))).toEqual(['c', 'a', 'b', 'd'])
  expect(ids(sidebarOrder(grouped, folded))).toEqual(['b', 'd'])
  expect(ids(sidebarOrder(grouped, { ...threads, collapsed: ['/work/one'] }))).toEqual(['d'])
  expect(ids(sidebarOrder(grouped, { ...folded, search: 'release' }))).toEqual(['a', 'b', 'c', 'd'])
})

test('interleaves pins across groups and loose threads before any unpinned row in each project', () => {
  const api = { id: 'api', name: 'Release' }
  const ui = { id: 'ui', name: 'Release' }

  const grouped = {
    preview: false,
    threads: [
      thread('loose', 'one', 'Idle'),
      thread('other', 'two', 'Idle', { group: api, pinnedAt: 50 }),
      thread('member', 'one', 'Idle', { group: api }),
      thread('old', 'one', 'Idle', { group: api, pinnedAt: 0 }),
      thread('middle', 'one', 'Idle', { group: ui, pinnedAt: 20 }),
      thread('solo', 'one', 'Idle', { pinnedAt: 10 }),
      thread('latest', 'one', 'Idle', { group: api, pinnedAt: 30 }),
    ],
  }

  expect(ids(sidebarOrder(grouped, threads))).toEqual([
    'latest',
    'middle',
    'solo',
    'old',
    'loose',
    'member',
    'other',
  ])

  const folded = { ...threads, collapsed: ['["/work/one","api"]'] }

  expect(ids(sidebarOrder(grouped, folded))).toEqual(['middle', 'solo', 'loose', 'other'])
})
