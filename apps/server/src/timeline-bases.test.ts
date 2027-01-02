import { expect, test } from 'bun:test'

import { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { threadDetail } from './thread-detail.fixture.ts'
import { makeTimelineBases } from './timeline-bases.ts'

const detail = (sequence: number, text = 'x'.repeat(100)): ThreadDetail => ({
  ...threadDetail,
  sequence,
  timeline: [{ _tag: 'Message', sequence: 1, role: 'User', text, sentAt: null }],
})

test('a closed watch returns its share of the budget', () => {
  const bases = makeTimelineBases(1000)
  const [first, second, third] = [bases.open(), bases.open(), bases.open()]

  first.frame(detail(1))

  second.frame(detail(1))

  second.close()

  third.frame(detail(1))

  expect(first.frame(detail(2))._tag).toBe('Patch')
})

test('a patch carries worker profiles only when they change', () => {
  const watch = makeTimelineBases().open()
  const reviewer = { id: ThreadId.make('reviewer'), name: 'reviewer' }
  const tester = { id: ThreadId.make('tester'), name: 'worker' }

  watch.frame({ ...detail(1), workerProfiles: [reviewer] })

  const unchanged = watch.frame({ ...detail(2), workerProfiles: [{ ...reviewer }] })
  const added = watch.frame({ ...detail(3), workerProfiles: [reviewer, tester] })
  const removed = watch.frame(detail(4))

  expect(unchanged._tag).toBe('Patch')
  expect(unchanged).not.toHaveProperty('workerProfiles')
  expect(unchanged).not.toHaveProperty('thread.workerProfiles')
  expect(added).toMatchObject({ _tag: 'Patch', workerProfiles: [reviewer, tester] })
  expect(removed).toMatchObject({ _tag: 'Patch', workerProfiles: [] })
})

test('a patch carries the task list only when it changes', () => {
  const watch = makeTimelineBases().open()
  const runId = RunId.make('run')
  const open = { runId, steps: [{ text: 'Read', status: 'InProgress' as const }] }
  const done = { runId, steps: [{ text: 'Read', status: 'Completed' as const }] }

  watch.frame({ ...detail(1), taskList: open })

  const unchanged = watch.frame({ ...detail(2), taskList: { ...open } })
  const changed = watch.frame({ ...detail(3), taskList: done })

  expect(unchanged._tag).toBe('Patch')
  expect(unchanged).not.toHaveProperty('taskList')
  expect(unchanged).not.toHaveProperty('thread.taskList')
  expect(changed).toMatchObject({ _tag: 'Patch', taskList: done })
})

test('a timeline above the budget and an older read always send a detail', () => {
  const runId = RunId.make('run')
  const oversized = makeTimelineBases(1000).open()

  const steps = Array.from({ length: 4 }, () => ({ text: 'Read', status: 'Pending' as const }))

  oversized.frame({ ...detail(1), taskList: { runId, steps } })

  expect(oversized.frame(detail(2))._tag).toBe('Detail')

  const bases = makeTimelineBases(1000)
  const large = bases.open()
  const stale = bases.open()

  large.frame(detail(1, 'x'.repeat(1000)))

  stale.frame(detail(5))

  expect(large.frame(detail(2))._tag).toBe('Detail')
  expect([stale.frame(detail(4))._tag, stale.frame(detail(6))._tag]).toEqual(['Detail', 'Detail'])
})

test('a lifecycle patch carries the latest read state instead of the one retained with the timeline', () => {
  const watch = makeTimelineBases().open()

  watch.frame({ ...detail(3), status: 'Done', unseenFailure: true, streaming: 'old' })

  const frame = watch.lifecycleFrame({
    lifecycle: { state: 'Completed', revision: 'done', at: 7 },
    status: 'Idle',
    streaming: '',
    unseenFailure: false,
  })

  expect(frame).toMatchObject({
    _tag: 'Patch',
    from: 3,
    thread: {
      status: 'Idle',
      unseenFailure: false,
      lifecycle: { state: 'Completed', revision: 'done' },
    },
    timeline: [],
  })

  expect(frame).not.toHaveProperty('thread.streaming')
})
