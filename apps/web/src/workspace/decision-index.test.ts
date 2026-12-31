import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ProjectDecision, ProjectDecisions } from '@harness/contracts/project-decisions'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

import { decisionIndex } from './decision-index.ts'

const thread = ThreadId.make('thread')

const user = (sequence: number) =>
  ({ _tag: 'Message', role: 'User', text: 'Go.', sentAt: null, sequence }) as const

const reply = (sequence: number) =>
  ({ ...user(sequence), role: 'Assistant', text: 'Done.', final: true }) as const

const resumed = (sequence: number) =>
  ({ _tag: 'RunContinued', background: true, sequence }) as const

const drafted = (number: number, sequence: number): ProjectDecision => ({
  number,
  choice: 'Round once.',
  instead: null,
  why: null,
  replaces: null,
  retired: false,
  author: 'Agent',
  source: { thread, sequence, revision: 0 },
  at: 0,
})

const placed = (timeline: ReadonlyArray<TimelineEntry>, ...sources: ReadonlyArray<number>) => {
  const view: ProjectDecisions = {
    project: '/project',
    thread,
    version: 'v1',
    permitted: true,
    observer: { enabled: true, model: 'observer', thinking: 'low' },
    decisions: sources.map((sequence, index) => drafted(index + 1, sequence)),
    proposal: null,
  }

  return [...decisionIndex(view).inline({ timeline, sequence: 100 })].map(([anchor, rows]) => [
    anchor,
    rows.map(({ number }) => number),
  ])
}

test('places an agent decision on the reply that completes its turn after background work', () => {
  const timeline = [user(1), reply(5), resumed(8), reply(10), user(12), reply(15)]

  expect(placed(timeline, 3)).toEqual([[10, [1]]])

  expect(placed(timeline, 9, 14)).toEqual([
    [10, [1]],
    [15, [2]],
  ])
})

test('keeps an agent decision on the last reply when the resumed run has none', () => {
  expect(placed([user(1), reply(5), resumed(8)], 3)).toEqual([[5, [1]]])
  expect(placed([user(1), resumed(8)], 9)).toEqual([[8, [1]]])
})

test('ignores a message that still waits in the queue below the reply', () => {
  expect(placed([user(1), reply(20), { ...user(10), queued: true }], 15)).toEqual([[20, [1]]])
})
