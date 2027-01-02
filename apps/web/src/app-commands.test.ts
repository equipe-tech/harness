import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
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
}

const draft = {
  ...blankDraft,
  trigger: Trigger.Open({ character: '/', start: 0, query: '', active: null }),
}

const noState = { stops: {}, archives: {}, drafts: {}, compactions: {} }

const shown = (
  detail: ThreadDetail,
  model: Parameters<typeof threadCommandContext>[1] = noState,
  connected = false,
) =>
  threadDrawer(draft, threadCommandContext(detail, model, detail, connected), nothing, true)
    ?.groups.filter(({ rows }) => rows.length > 0)
    .map(({ label, rows }) => [label, rows.map((row) => row.label)])

test('lists the commands that apply to the thread under Commands', () => {
  expect([
    shown(thread),
    shown({ ...thread, status: 'Running', runId }),
    shown(
      { ...thread, status: 'Failed', runId },
      { ...noState, stops: { [id]: { ...idleStop, runId, sending: true } } },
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

test('offers /compact only when the server can compact the thread', () => {
  const message = { _tag: 'Message', role: 'User', sequence: 1, text: 'Hi', sentAt: null } as const
  const talked = { ...thread, timeline: [message] }
  const queued = { _tag: 'Compaction', sequence: 2, status: 'Queued' } as const
  const question = { runId, toolCallId: ToolCallId.make('ask'), questions: [] }

  const offered = (detail: ThreadDetail, model = noState, connected = true) =>
    JSON.stringify(shown(detail, model, connected)).includes('/compact')

  const sending = { ...noState, compactions: { [id]: { sending: true, problem: null } } }

  expect([
    offered(talked),
    offered({ ...talked, status: 'Running', runId }),
    offered(thread),
    offered(talked, noState, false),
    offered(talked, sending),
    offered({ ...talked, status: 'Failed', runId, timeline: [message, queued] }),
    offered({ ...talked, status: 'Running', runId, timeline: [message, queued] }),
    offered({ ...talked, pendingQuestion: question }),
    offered({ ...talked, archivedAt: 1 }),
    offered({ ...talked, coordinator: ThreadId.make('coordinator') }),
  ]).toEqual([true, true, false, false, false, true, false, false, false, false])
})
