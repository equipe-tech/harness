import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadCommandContext, threadDrawer } from './app-commands.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { Trigger } from './workspace/composer-trigger.ts'
import { idleStop } from './workspace/run-stop-state.ts'
import { blankDraft } from './workspace/thread-draft.ts'

const id = ThreadId.make('thread-commands')
const runId = RunId.make('run-commands')

const thread = threadDetail({
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Commands',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

const nothing = {
  files: AsyncResult.initial(),
  workers: [],
  scope: undefined,
  now: null,
  skills: AsyncResult.initial(),
  recentPullRequests: AsyncResult.initial(),
  foundPullRequests: AsyncResult.initial(),
}

const draft = {
  ...blankDraft,
  trigger: Trigger.Open({ character: '/', start: 0, query: '', active: null }),
}

const shown = (
  detail: ThreadDetail,
  model: Parameters<typeof threadCommandContext>[1] = { stops: {}, archives: {}, drafts: {} },
) =>
  threadDrawer(draft, threadCommandContext(detail, model), nothing, true)
    ?.groups.filter(({ rows }) => rows.length > 0)
    .map(({ label, rows }) => [label, rows.map((row) => row.label)])

test('lists the commands that apply to the thread under Commands', () => {
  expect([
    shown(thread),
    shown({ ...thread, status: 'Running', runId }),
    shown(
      { ...thread, status: 'Failed', runId },
      { stops: { [id]: { ...idleStop, runId, sending: true } }, archives: {}, drafts: {} },
    ),
    shown({ ...thread, archivedAt: 1 }),
    shown({ ...thread, coordinator: ThreadId.make('coordinator') }),
  ]).toEqual([
    [['Commands', ['/model', '/archive', '/new']]],
    [['Commands', ['/stop', '/new']]],
    [['Commands', ['/new']]],
    [['Commands', ['/model', '/new']]],
    [['Commands', ['/model', '/new']]],
  ])
})
