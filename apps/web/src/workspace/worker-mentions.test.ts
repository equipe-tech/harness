import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { mentionDrawer } from './worker-mentions.ts'

const worker = (
  id: string,
  title: string,
  provider: ThreadSummary['provider'],
  status: ThreadSummary['status'],
): ThreadSummary => ({
  id: ThreadId.make(id),
  project: '/work/harness',
  projectName: 'harness',
  title,
  provider,
  status,
  lastActivityAt: null,
  coordinator: ThreadId.make('coordinator'),
})

const workers = [
  worker('worker-reopen', 'Quote reopen test', 'Codex', 'Running'),
  worker('worker-audit', 'Audit rounding', 'Claude', 'Waiting'),
  worker('worker-quota', 'Quota report', 'Codex', 'Done'),
]

const shown = (
  files: Parameters<typeof mentionDrawer>[0],
  query: string,
  shownWorkers: ReadonlyArray<ThreadSummary> = workers,
) => {
  const {
    groups = [],
    empty,
    searching,
  } = mentionDrawer(
    files,
    { workers: shownWorkers, scope: undefined, now: null },
    query,
    (chip) => chip,
  ) ?? {}

  return {
    rows: groups.flatMap(({ label, rows }) =>
      rows.map((row) => [label, row.icon, row.label, row.description, row.picked]),
    ),
    empty,
    searching,
  }
}

test('lists the workers whose title starts with the query before Files with provider, status, and chip', () => {
  expect(shown(AsyncResult.success(['src/quote-draft.ts']), 'QUO')).toEqual({
    rows: [
      [
        'Agents',
        { provider: 'Codex' },
        'Quote reopen test',
        'Worker of this thread, running',
        {
          label: '@Quote reopen test',
          target: { _tag: 'Worker', thread: ThreadId.make('worker-reopen'), provider: 'Codex' },
        },
      ],
      [
        'Agents',
        { provider: 'Codex' },
        'Quota report',
        'Worker of this thread, done',
        {
          label: '@Quota report',
          target: { _tag: 'Worker', thread: ThreadId.make('worker-quota'), provider: 'Codex' },
        },
      ],
      [
        'Files',
        'fileCode',
        'quote-draft.ts',
        'src',
        { label: '@src/quote-draft.ts', target: { _tag: 'File', path: 'src/quote-draft.ts' } },
      ],
    ],
    empty: 'No matching file or agent',
    searching: undefined,
  })
})

test('filters local workers during debounce and ignores stale file matches until the search settles', () => {
  expect([
    shown(AsyncResult.initial(), 'AUD').rows.map((row) => row[2]),
    shown(AsyncResult.initial(true), '').rows.map((row) => row[2]),
    shown(AsyncResult.success(['old.ts'], { waiting: true }), 'quo').rows.map((row) => row[2]),
  ]).toEqual([
    ['Audit rounding'],
    ['Quote reopen test', 'Audit rounding', 'Quota report'],
    ['Quote reopen test', 'Quota report'],
  ])
})

test('shows every worker for an empty query and keeps file status when no workers match', () => {
  expect([
    shown(AsyncResult.success([]), '').rows.map(([label, icon, name, description]) => [
      label,
      icon,
      name,
      description,
    ]),
    shown(AsyncResult.initial(true), 'zz'),
    shown(AsyncResult.initial(), 'q'.repeat(257)),
    shown(AsyncResult.success([]), 'zz'),
    shown(AsyncResult.fail(new WorkspaceError({ reason: 'Unavailable' })), 'audit'),
    shown(AsyncResult.success([]), 'zz', []).empty,
  ]).toEqual([
    [
      ['Agents', { provider: 'Codex' }, 'Quote reopen test', 'Worker of this thread, running'],
      [
        'Agents',
        { provider: 'Claude' },
        'Audit rounding',
        'Worker of this thread, waiting for the coordinator',
      ],
      ['Agents', { provider: 'Codex' }, 'Quota report', 'Worker of this thread, done'],
    ],
    { rows: [], empty: 'Searching files…', searching: true },
    { rows: [], empty: 'The path is too long to search', searching: undefined },
    { rows: [], empty: 'No matching file or agent', searching: undefined },
    {
      rows: [
        [
          'Agents',
          { provider: 'Claude' },
          'Audit rounding',
          'Worker of this thread, waiting for the coordinator',
          {
            label: '@Audit rounding',
            target: { _tag: 'Worker', thread: ThreadId.make('worker-audit'), provider: 'Claude' },
          },
        ],
      ],
      empty: 'Could not search the files',
      searching: undefined,
    },
    'No matching file',
  ])
})

test('puts a worker title with line breaks on one line in its chip', () => {
  const titled = [worker('worker-split', 'Quote\rreopen\u2028test', 'Codex', 'Done')]

  expect(shown(AsyncResult.success([]), 'reopen', titled).rows).toEqual([
    [
      'Agents',
      { provider: 'Codex' },
      'Quote\rreopen\u2028test',
      'Worker of this thread, done',
      {
        label: '@Quote reopen test',
        target: { _tag: 'Worker', thread: ThreadId.make('worker-split'), provider: 'Codex' },
      },
    ],
  ])
})

test('tells equal threads apart by their last activity and their tooltip', () => {
  const hour = 3_600_000
  const { coordinator: _, ...thread } = worker('one', 'Release plan', 'Codex', 'Idle')

  const threads = [
    { ...thread, lastActivityAt: 9 * hour },
    {
      ...thread,
      id: ThreadId.make('two'),
      lastActivityAt: 7 * hour,
      group: { id: 'payments', name: 'Payments' },
    },
  ]

  const drawer = mentionDrawer(
    AsyncResult.success([]),
    {
      workers: [],
      scope: { threads, project: thread.project, from: null },
      now: 10 * hour,
    },
    'release',
    (chip) => chip,
  )

  expect(
    drawer?.groups.flatMap(({ rows }) =>
      rows.map((row) => [row.description, row.aside, row.title]),
    ),
  ).toEqual([
    ['Idle', '1h ago', 'Release plan · Idle'],
    ['Idle · Payments', '3h ago', 'Release plan · Idle · Payments'],
  ])
})
