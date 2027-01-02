import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'

import { threadDetail, threadSummary } from '../../app-scene.test-utils.ts'
import { applyThreadFrame } from './thread-frames.ts'

test('a patch without a task list keeps the one on screen', () => {
  const thread = threadDetail(threadSummary({ id: ThreadId.make('planned') }))
  const runId = RunId.make('run')
  const open = { runId, steps: [{ text: 'Read', status: 'InProgress' as const }] }
  const cleared = { runId, steps: [] }
  const { timeline: _, ...header } = { ...thread, sequence: 2 }
  const held = { ...thread, sequence: 1, taskList: open }

  const patch = { _tag: 'Patch', from: 1, thread: header, timeline: [] } as const

  expect(applyThreadFrame(held, patch)?.taskList).toEqual(open)
  expect(applyThreadFrame(held, { ...patch, taskList: cleared })?.taskList).toEqual(cleared)
})
