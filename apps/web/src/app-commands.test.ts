import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadCommandContext, threadDrawer } from './app-commands.ts'
import { idleStop } from './app-state.ts'
import { Trigger } from './workspace/composer-trigger.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const id = ThreadId.make('thread-commands')
const runId = RunId.make('run-commands')

const thread: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Commands',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const nothing = { files: AsyncResult.initial(), workers: [], skills: AsyncResult.initial() }

const typed = (query: string) => ({
  ...blankDraft,
  trigger: Trigger.Open({ character: '/', start: 0, query, active: null }),
})

const shown = (
  detail: ThreadDetail,
  query = '',
  model: Parameters<typeof threadCommandContext>[1] = { stops: {}, archives: {} },
) =>
  threadDrawer(typed(query), threadCommandContext(detail, model), nothing, true)
    ?.groups.filter(({ rows }) => rows.length > 0)
    .map(({ label, rows }) => [label, rows.map((row) => `${row.label} ${row.description}`)])

test('lists the commands that apply to the thread under Commands', () => {
  expect([
    shown(thread),
    shown({ ...thread, status: 'Running', runId }),
    shown({ ...thread, status: 'Failed', runId }, '', {
      stops: { [id]: { ...idleStop, runId, sending: true } },
      archives: {},
    }),
    shown({ ...thread, archivedAt: 1 }),
    shown({ ...thread, coordinator: ThreadId.make('coordinator') }),
  ]).toEqual([
    [
      [
        'Commands',
        [
          '/model Switch the model of this thread',
          '/archive Archive this thread',
          '/new Start a new chat in this project',
        ],
      ],
    ],
    [['Commands', ['/stop Stop the current run', '/new Start a new chat in this project']]],
    [['Commands', ['/new Start a new chat in this project']]],
    [
      [
        'Commands',
        ['/model Switch the model of this thread', '/new Start a new chat in this project'],
      ],
    ],
    [
      [
        'Commands',
        ['/model Switch the model of this thread', '/new Start a new chat in this project'],
      ],
    ],
  ])
})

test('filters the commands by the typed query and opens nothing while the draft is closed or sent', () => {
  expect([
    shown(thread, 'AR'),
    shown(thread, 'e'),
    shown(thread, 'depl'),
    threadDrawer(
      blankDraft,
      threadCommandContext(thread, { stops: {}, archives: {} }),
      nothing,
      true,
    ),
    threadDrawer(
      { ...typed(''), sending: true },
      threadCommandContext(thread, { stops: {}, archives: {} }),
      nothing,
      true,
    ),
  ]).toEqual([
    [['Commands', ['/archive Archive this thread']]],
    [
      [
        'Commands',
        [
          '/model Switch the model of this thread',
          '/archive Archive this thread',
          '/new Start a new chat in this project',
        ],
      ],
    ],
    [],
    undefined,
    undefined,
  ])
})
