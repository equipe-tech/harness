import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { retryWait, runActivity } from './run-activity.ts'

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

const retrying: ThreadDetail = {
  ...thread,
  timeline: [
    {
      _tag: 'Work',
      sequence: 1,
      open: true,
      startedAt: 1000,
      finishedAt: null,
      steps: [{ _tag: 'Retry', sequence: 2, reason: 'RateLimited', attempt: 1, retryAt: 9000 }],
    },
  ],
}

test('names what a running thread does from its text and its running tool calls', () => {
  expect(
    [
      thread,
      { ...thread, runningTools: ['Script', 'Read'] as const },
      { ...thread, runningTools: ['Task', 'Command', 'Task'] as const },
      { ...thread, runningTools: ['Task', 'WorkerMessage'] as const },
      { ...thread, runningTools: ['Command'] as const, streaming: 'The total' },
    ].map(runActivity),
  ).toEqual(['Thinking', 'Reading a file', 'Waiting for 2 tasks', 'Waiting for 2 tasks', 'Writing'])
})

test('waits for a retry only while the retry is the last thing that the run did', () => {
  expect(
    [
      thread,
      retrying,
      { ...retrying, runningTools: ['Read'] as const },
      { ...retrying, streaming: 'The total' },
    ].map(retryWait),
  ).toEqual([null, 9000, null, null])
})
