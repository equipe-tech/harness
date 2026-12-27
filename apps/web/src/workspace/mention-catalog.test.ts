import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'

import { foundMentions } from './mention-catalog.ts'

const project = '/work/harness'

const thread = (id: string, title: string, more: Partial<ThreadSummary> = {}): ThreadSummary => ({
  id: ThreadId.make(id),
  project,
  projectName: 'harness',
  title,
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  ...more,
})

const found = (
  threads: ReadonlyArray<ThreadSummary>,
  query: string,
  from: string | null = null,
) => {
  const { threads: rows, groups } = foundMentions(
    { threads, project, from: from === null ? null : ThreadId.make(from) },
    query,
  )

  return {
    threads: rows.map(({ entry }) => String(entry.thread.id)),
    groups: groups.map(({ entry }) => [entry.group.id, entry.count]),
  }
}

test('puts exact and prefix titles before other matches, then the most recent, five at most', () => {
  const threads = [
    thread('inside-old', 'The release', { lastActivityAt: 1 }),
    thread('inside-new', 'Next release', { lastActivityAt: 90 }),
    thread('prefix-old', 'Release notes', { lastActivityAt: 2 }),
    thread('other', 'Invoices', { lastActivityAt: 99 }),
    thread('prefix-new', 'Release plan', { lastActivityAt: 3 }),
    thread('exact', 'Release', { lastActivityAt: 0 }),
    thread('inside-mid', 'Old release', { lastActivityAt: 50 }),
  ]

  expect(found(threads, 'release').threads).toEqual([
    'exact',
    'prefix-new',
    'prefix-old',
    'inside-new',
    'inside-mid',
  ])
})

test('matches a later word of an accented title', () => {
  const threads = [thread('a', 'Revisão de Orçamento'), thread('b', 'Review')]

  expect(found(threads, 'orcamento').threads).toEqual(['a'])
})

test('offers only unarchived coordinators of the project, and groups with another member', () => {
  const release = { id: 'release', name: 'Release' }
  const lonely = { id: 'lonely', name: 'Release alone' }
  const lifecycle = { state: 'Completed', revision: 'one', at: 1 } as const

  const threads = [
    thread('own', 'Release own', { group: lonely }),
    thread('done', 'Release done', { group: release, lifecycle }),
    thread('later', 'Release later', { lifecycle: { ...lifecycle, state: 'Snoozed' } }),
    thread('archived', 'Release archived', { archivedAt: 1, group: release }),
    thread('worker', 'Release worker', { coordinator: ThreadId.make('own') }),
    thread('elsewhere', 'Release elsewhere', { project: '/other', group: release }),
    thread('untitled', '  '),
  ]

  expect(found(threads, '', 'own')).toEqual({
    threads: ['done', 'later'],
    groups: [['release', 1]],
  })
})

test('leaves out threads on their way out and counts their groups without them', () => {
  const release = { id: 'release', name: 'Release' }
  const gone = { id: 'gone', name: 'Release gone' }

  const threads = [
    thread('a', 'Release a', { group: release }),
    thread('b', 'Release b', { group: release }),
    thread('c', 'Release c', { group: gone }),
  ]

  const scope = { threads, project, from: null }
  const all = foundMentions(scope, 'release')

  const kept = foundMentions(
    { ...scope, leaving: [ThreadId.make('b'), ThreadId.make('c')] },
    'release',
  )

  expect([all, kept].map(({ groups }) => groups.map(({ entry }) => entry.count))).toEqual([
    [2, 1],
    [1],
  ])

  expect(kept.threads.map(({ entry }) => entry.thread.id)).toEqual([ThreadId.make('a')])
})

test('follows one changed thread like a fresh list, in rank, name, group and activity', () => {
  const release = { id: 'release', name: 'Release ship' }
  const audit = { id: 'audit', name: 'Release audit' }

  const listed = [
    thread('a', 'Release a', { group: release, lastActivityAt: 5 }),
    thread('b', 'Release b', { group: audit, lastActivityAt: 6 }),
    thread('c', 'Other', { group: audit, lastActivityAt: 1 }),
  ]

  const after = (id: string, change: Partial<ThreadSummary>) => {
    const next = listed.map((row) => (row.id === id ? { ...row, ...change } : row))

    found(listed, 'release')

    return found(next, 'release')
  }

  expect([
    found(listed, 'release'),
    after('a', { lastActivityAt: 9 }),
    after('c', { title: 'Release', status: 'Running' }),
    after('b', { lastActivityAt: 0 }),
    after('c', { group: release }),
    found(listed, 'release'),
  ]).toEqual([
    {
      threads: ['b', 'a'],
      groups: [
        ['audit', 2],
        ['release', 1],
      ],
    },
    {
      threads: ['a', 'b'],
      groups: [
        ['release', 1],
        ['audit', 2],
      ],
    },
    {
      threads: ['c', 'b', 'a'],
      groups: [
        ['audit', 2],
        ['release', 1],
      ],
    },
    {
      threads: ['a', 'b'],
      groups: [
        ['release', 1],
        ['audit', 2],
      ],
    },
    {
      threads: ['b', 'a'],
      groups: [
        ['audit', 1],
        ['release', 2],
      ],
    },
    {
      threads: ['b', 'a'],
      groups: [
        ['audit', 2],
        ['release', 1],
      ],
    },
  ])
})

test('answers the same query again for another thread without its own row', () => {
  const threads = [thread('a', 'Release a'), thread('b', 'Release b')]

  expect([found(threads, 'release', 'a').threads, found(threads, 'release', 'b').threads]).toEqual([
    ['b'],
    ['a'],
  ])
})

test('keeps the results while other projects change and refreshes them with the project', () => {
  const listed = [thread('a', 'Release'), thread('b', 'Other', { project: '/other' })]
  const scope = { project, from: null }
  const first = foundMentions({ ...scope, threads: listed }, 'release')
  const [release, other] = listed

  if (release === undefined || other === undefined) {
    throw new Error('Expected two threads')
  }

  const unrelated = [release, { ...other, status: 'Running' as const }]
  const renamed = [{ ...release, title: 'Invoices' }, other]

  expect(foundMentions({ ...scope, threads: unrelated }, 'release')).toBe(first)
  expect(found(renamed, 'release').threads).toEqual([])
  expect(found(renamed, 'inv').threads).toEqual(['a'])
})
