import { expect, test } from 'bun:test'

import { NoticeId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { retryWait } from './run-activity.ts'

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

const notice = {
  _tag: 'ThreadNotice',
  sequence: 3,
  notice: NoticeId.make('hold'),
  source: ThreadId.make('lead'),
  text: 'Hold.',
  sentAt: null,
} as const

const [work] = retrying.timeline

const closed =
  work?._tag === 'Work' ? { ...work, open: false, finishedAt: 2000 } : expect.unreachable()

test('a notice does not hide the retry, whether the run has read it or not', () => {
  const after = (...timeline: ThreadDetail['timeline']) => retryWait({ ...retrying, timeline })

  expect(after(...retrying.timeline, { ...notice, queued: true })).toBe(9000)
  expect(after(closed, notice)).toBe(9000)
  expect(after(closed, notice, { ...notice, sequence: 4, queued: true })).toBe(9000)
})

test('the retried response or the end of the run ends the wait after a notice', () => {
  const timeline = [closed, notice]

  expect(retryWait({ ...retrying, timeline, streaming: 'The total' })).toBeNull()

  expect(
    retryWait({
      ...retrying,
      timeline: [
        ...timeline,
        { ...closed, sequence: 5, steps: [{ _tag: 'Thought', sequence: 5, text: 'Adding.' }] },
      ],
    }),
  ).toBeNull()

  expect(
    retryWait({
      ...retrying,
      timeline: [
        ...timeline,
        { _tag: 'RunStopped', sequence: 5, cause: 'Failed', reason: 'StreamFailed' },
      ],
    }),
  ).toBeNull()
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
