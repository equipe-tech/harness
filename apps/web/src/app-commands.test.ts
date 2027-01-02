import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'

import { threadCommandContext, threadCommands, threadDrawer } from './app-commands.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { commandMessage } from './workspace/composer-commands.ts'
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

const shown = (
  detail: ThreadDetail,
  model: Parameters<typeof threadCommandContext>[1] = {
    stops: {},
    archives: {},
    drafts: {},
    forks: {},
  },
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
      {
        stops: { [id]: { ...idleStop, runId, sending: true } },
        archives: {},
        drafts: {},
        forks: {},
      },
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

const reply = (sequence: number, forkable: boolean) => ({
  _tag: 'Message' as const,
  sequence,
  role: 'Assistant' as const,
  text: 'Done.',
  sentAt: null,
  ...(forkable && { forkable: true as const }),
})

const requested = (detail: ThreadDetail, connected = true) =>
  commandMessage(
    threadCommands,
    threadCommandContext(
      detail,
      { stops: {}, archives: {}, drafts: {}, forks: {} },
      detail,
      connected,
    ),
    'fork',
  )

test('offers a fork of the last settled reply, or of the inherited conversation before one exists', () => {
  const answered = { ...thread, timeline: [reply(3, true), reply(7, true), reply(9, false)] }
  const inherited = { thread: ThreadId.make('source'), forked: true as const }

  expect(requested(answered)).toEqual(
    AppMessage.RequestedFork({ thread: id, response: { thread: id, sequence: 7 } }),
  )

  expect(requested({ ...thread, inherited })).toEqual(AppMessage.RequestedFork({ thread: id }))
  expect(requested(thread)).toBeUndefined()
  expect(requested(answered, false)).toBeUndefined()
  expect(requested({ ...answered, archivedAt: 1 })).toBeUndefined()
  expect(requested({ ...answered, coordinator: ThreadId.make('parent') })).toBeUndefined()
})
