import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'

import { idleArchiveChange } from './components/ThreadArchive.ts'
import {
  adjacentThread,
  attentionQueue,
  inboxCount,
  projectGroups,
  sidebarOrder,
} from './sidebar-order.ts'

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

test('keeps set-aside threads searchable and lists only open shelves and the open thread after the live rows', () => {
  const group = { id: 'build', name: 'Release' }
  const completed = { state: 'Completed', revision: 'a', at: 1 } as const
  const snoozed = { state: 'Snoozed', revision: 'b', at: 2 } as const

  const listed = {
    preview: false,
    threads: [
      thread('old', 'one', 'Failed', { group, lifecycle: completed, pinnedAt: 8 }),
      thread('later', 'one', 'Done', { group, lifecycle: { ...snoozed, until: 9 } }),
      thread('active', 'one', 'Idle', { group, lifecycle: { ...completed, state: 'Active' } }),
      thread('never', 'one', 'Failed', { group, lifecycle: snoozed }),
      thread('new', 'one', 'Done', { group, lifecycle: { ...completed, at: 5 } }),
      thread('soon', 'one', 'Running', { group, lifecycle: { ...snoozed, until: 7 } }),
      thread('stored', 'one', 'Done', { group, lifecycle: completed, archivedAt: 8 }),
      thread('worker', 'one', 'Running', { group, coordinator: ThreadId.make('soon') }),
    ],
  }

  expect(ids(sidebarOrder(listed, threads))).toEqual(['active'])

  for (const view of ['Threads', 'Activity'] as const) {
    const state = { ...threads, view }

    expect(ids(sidebarOrder(listed, { ...state, selected: ThreadId.make('old') }))).toEqual([
      'active',
      'old',
    ])

    expect(ids(sidebarOrder(listed, { ...state, openShelves: ['Completed', 'Snoozed'] }))).toEqual([
      'active',
      'soon',
      'later',
      'never',
      'new',
      'old',
    ])

    expect(
      ids(
        sidebarOrder(listed, {
          ...state,
          openShelves: ['Completed'],
          completedShown: 1,
          selected: ThreadId.make('old'),
        }),
      ),
    ).toEqual(['active', 'new', 'old'])
  }

  expect(ids(sidebarOrder(listed, { ...threads, view: 'Archived' }))).toEqual(['stored'])

  expect(ids(sidebarOrder(listed, { ...threads, search: 'release' }))).toEqual([
    'active',
    'old',
    'new',
    'later',
    'never',
    'soon',
  ])

  expect(attentionQueue(listed.threads)).toEqual([])
  expect(inboxCount(listed.threads, null)).toBe(0)

  const restored = sidebarOrder(listed, {
    ...threads,
    openShelves: ['Completed'],
    archives: { stored: { ...idleArchiveChange, target: 'Active', sending: true } },
  })

  expect(ids(restored)).toEqual(['active', 'new', 'old', 'stored'])
  expect(restored.at(-1)?.group).toEqual(group)
})

test('prioritizes live questions, unseen failures and unread results oldest first with stable ties', () => {
  const seen = { ...thread('seen', 'one', 'Failed'), unseenFailure: false }

  const rows = [
    thread('d2', 'two', 'Done', { lastActivityAt: 4, pinnedAt: 80 }),
    thread('f2', 'one', 'Failed', { lastActivityAt: 9 }),
    thread('w2', 'two', 'Waiting', { lastActivityAt: 30 }),
    thread('d1', 'one', 'Done', { lastActivityAt: 2 }),
    thread('f1', 'two', 'Failed', { lastActivityAt: 6 }),
    thread('w1', 'one', 'Waiting', { lastActivityAt: 20 }),
    thread('w3', 'two', 'Waiting', { lastActivityAt: 30 }),
    thread('worker', 'one', 'Waiting', { coordinator: ThreadId.make('w1') }),
    thread('archived', 'two', 'Done', { archivedAt: 1 }),
    thread('running', 'one', 'Running'),
    thread('idle', 'two', 'Idle', { alert: { kind: 'Done', sequence: 3 } }),
    seen,
  ]

  expect(ids(attentionQueue(rows.toReversed()))).toEqual(['w1', 'w2', 'w3', 'f1', 'f2', 'd1', 'd2'])

  const listed = { preview: false, threads: rows }
  const inbox = { ...threads, view: 'Inbox' } as const

  expect(ids(sidebarOrder(listed, inbox))).toEqual(['w1', 'w2', 'w3', 'f1', 'f2', 'd1', 'd2'])

  const read = rows.map((row) => (row.id === 'd1' ? { ...row, status: 'Idle' as const } : row))
  const keptResult = { id: ThreadId.make('d1'), status: 'Done' } as const

  expect(ids(attentionQueue(read, keptResult))).toEqual(['w1', 'w2', 'w3', 'f1', 'f2', 'd1', 'd2'])

  const rerun = rows.map((row) => (row.id === 'd1' ? { ...row, status: 'Running' as const } : row))

  expect(ids(attentionQueue(rerun, keptResult))).toEqual(['w1', 'w2', 'w3', 'f1', 'f2', 'd2'])
})

test('drops a kept result once a newer event of its thread is read', () => {
  const alert = { kind: 'Done', sequence: 4 } as const
  const kept = { id: ThreadId.make('d1'), status: 'Done', alert } as const
  const read = { ...thread('d1', 'one', 'Idle'), alert }
  const rerun = { ...read, alert: { kind: 'Done', sequence: 9 } } as const

  expect(ids(attentionQueue([read], kept))).toEqual(['d1'])
  expect(ids(attentionQueue([rerun], kept))).toEqual([])
})

test('keeps the selected member visible once without dropping collapsed group membership', () => {
  const group = { id: 'api', name: 'API' }
  const pin = thread('pin', 'one', 'Idle', { group, pinnedAt: 3 })
  const member = thread('member', 'one', 'Waiting', { group })
  const other = thread('other', 'one', 'Done', { group: { name: 'UI', id: 'ui' } })
  const rows = [other, member, thread('hidden', 'one', 'Idle', { group }), pin]
  const folded = { ...threads, collapsed: ['["/work/one","api"]'] }
  const grouped = { preview: false, threads: rows }
  const sections = projectGroups(rows, false, folded.collapsed, member.id)

  expect(
    sections.map(({ project, groupId, members, threads: shown }) => [
      project,
      groupId,
      ids(members),
      ids(shown),
    ]),
  ).toEqual([
    ['/work/one', null, ['other', 'member', 'hidden', 'pin'], []],
    ['/work/one', 'api', ['pin', 'member', 'hidden'], ['member']],
    ['/work/one', 'ui', ['other'], ['other']],
  ])

  expect(ids(sidebarOrder(grouped, { ...folded, selected: pin.id }))).toEqual(['pin', 'other'])

  expect(ids(sidebarOrder(grouped, { ...folded, selected: member.id }))).toEqual([
    'member',
    'other',
  ])

  expect(ids(sidebarOrder({ ...grouped, threads: [member, other] }, threads))).toEqual([
    'member',
    'other',
  ])

  expect(ids(sidebarOrder({ ...grouped, threads: [other, member] }, threads))).toEqual([
    'member',
    'other',
  ])
})

test('keeps failed startups in Activity without a permanent Inbox entry or badge', () => {
  const start = thread('startup', 'one', 'Failed', { starting: true, alert: null })
  const listed = { preview: false, threads: [start] }

  expect(ids(sidebarOrder(listed, { ...threads, view: 'Activity' }))).toEqual(['startup'])
  expect(ids(sidebarOrder(listed, { ...threads, view: 'Inbox' }))).toEqual([])
  expect(inboxCount(listed.threads, null)).toBe(0)
})

test('orders the shown coordinators like the sidebar in each view', () => {
  expect([
    ids(sidebarOrder(workspace, threads)),
    ids(sidebarOrder(workspace, { ...threads, view: 'Activity' })),
    ids(sidebarOrder(workspace, { ...threads, view: 'Archived' })),
    ids(sidebarOrder(workspace, { ...threads, view: 'Archived', search: 'beta' })),
  ]).toEqual([['a2', 'a1', 'c1'], ['b1', 'a2', 'c1', 'a1'], ['z2', 'z1'], ['b1']])
})

test('keeps projects in path order when their threads arrive by position', () => {
  const listed = {
    preview: false,
    threads: [
      thread('b2', 'beta', 'Idle', { position: 40 }),
      thread('a2', 'alpha', 'Idle', { position: 30 }),
      thread('a1', 'alpha', 'Idle', { position: 20, archivedAt: 5 }),
      thread('b1', 'beta', 'Idle', { position: 10 }),
    ],
  }

  const open = { ...threads, collapsed: [] }
  const archives = { a1: { ...idleArchiveChange, target: 'Active' as const, sending: true } }

  expect(ids(sidebarOrder(listed, open))).toEqual(['a2', 'b2', 'b1'])
  expect(ids(sidebarOrder(listed, { ...open, view: 'Activity' }))).toEqual(['b2', 'a2', 'b1'])
  expect(ids(sidebarOrder(listed, { ...open, archives }))).toEqual(['a1', 'a2', 'b2', 'b1'])
})

test('keeps threads archived together in project and ID order whatever their position', () => {
  const listed = {
    preview: false,
    threads: [
      thread('b1', 'beta', 'Idle', { position: 40, archivedAt: 5 }),
      thread('a2', 'alpha', 'Idle', { position: 30, archivedAt: 5 }),
      thread('a1', 'alpha', 'Idle', { position: 20, archivedAt: 5 }),
    ],
  }

  expect(ids(sidebarOrder(listed, { ...threads, view: 'Archived' }))).toEqual(['a1', 'a2', 'b1'])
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
    'old',
    'middle',
    'solo',
    'latest',
    'loose',
    'member',
    'other',
  ])

  const folded = { ...threads, collapsed: ['["/work/one","api"]'] }

  expect(ids(sidebarOrder(grouped, folded))).toEqual(['middle', 'solo', 'loose', 'other'])
})
