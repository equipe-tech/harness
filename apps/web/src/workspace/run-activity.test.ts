import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail, WorkStep } from '@harness/contracts/workspace-rpc'

import { runActivity } from './run-activity.ts'

type Tool = Extract<WorkStep, { _tag: 'Tool' }>

const thread: ThreadDetail = {
  id: ThreadId.make('thread-activity'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the rounding',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
  sequence: 0,
  runId: RunId.make('run-activity'),
  runStartedAt: 1000,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const tool = (kind: Tool['kind'], status: Tool['status']): Tool => ({
  _tag: 'Tool',
  sequence: 1,
  kind,
  name: 'tool',
  target: '',
  status,
  startedAt: null,
  finishedAt: null,
})

const working = (steps: ReadonlyArray<WorkStep>, open = true): ThreadDetail => ({
  ...thread,
  timeline: [{ _tag: 'Work', sequence: 1, open, startedAt: 1000, finishedAt: null, steps }],
})

const retry: WorkStep = {
  _tag: 'Retry',
  sequence: 2,
  reason: 'RateLimited',
  attempt: 1,
  retryAt: 9000,
}

test('names what a running thread does from its latest unfinished step', () => {
  expect(
    [
      thread,
      working([tool('Read', 'Completed')]),
      working([tool('Command', 'Running'), tool('Read', 'Completed')]),
      working([tool('Command', 'Running')], false),
      working([tool('Task', 'Running'), tool('Task', 'Completed'), tool('Task', 'Running')]),
      working([tool('Read', 'Completed'), retry]),
      { ...working([tool('Command', 'Running')]), streaming: 'The total' },
    ].map(runActivity),
  ).toEqual([
    'Thinking',
    'Thinking',
    'Running a command',
    'Running a command',
    'Waiting for 2 tasks',
    'Retrying',
    'Writing',
  ])
})
