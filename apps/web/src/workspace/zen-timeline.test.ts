import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { legacyQuestion } from '@harness/contracts/question'
import type { WorkStep } from '@harness/contracts/workspace-rpc'

import { zenProgress, zenTailNotice, zenTranscript, zenWorkNotices } from './zen-timeline.ts'

const text = (sequence: number, role: 'User' | 'Assistant', body: string) =>
  ({ _tag: 'Message', sequence, role, text: body, sentAt: null }) as const

test('keeps every marked final item and never promotes an unmarked assistant item at a turn boundary', () => {
  const timeline = [
    text(1, 'User', 'Inspect.'),
    text(2, 'Assistant', 'Looking.'),
    { ...text(3, 'Assistant', 'File found.'), final: true },
    { ...text(4, 'Assistant', 'No edits needed.'), final: true },
    text(5, 'User', 'Repair.'),
    text(6, 'Assistant', 'Editing.'),
    text(7, 'User', 'Pause.'),
    { _tag: 'RunStopped', sequence: 8, cause: 'Paused' },
    { _tag: 'RunContinued', sequence: 9 },
    text(10, 'Assistant', 'Still working.'),
  ] as const

  expect(zenTranscript(timeline).map(({ sequence }) => sequence)).toEqual([1, 3, 4, 5, 7, 8, 9])
})

const tool = {
  _tag: 'Tool',
  kind: 'Read',
  name: 'read',
  target: 'internal/path',
  startedAt: null,
  finishedAt: null,
} as const

test('shows worker questions and minimal failure details without exposing ordinary work or tool targets', () => {
  const steps: ReadonlyArray<WorkStep> = [
    { ...tool, sequence: 3, status: 'Failed' },
    { _tag: 'WorkerQuestion', sequence: 4, text: 'Which file?' },
    { _tag: 'Thought', sequence: 5, text: 'Choosing a file.' },
    { ...tool, sequence: 6, status: 'Interrupted' },
    { ...tool, sequence: 7, status: 'Completed' },
  ]

  expect(zenWorkNotices(steps, {})).toEqual([
    { sequence: 3, text: 'read failed.' },
    { sequence: 4, text: 'A worker asked: Which file?' },
    { sequence: 6, text: 'read interrupted.' },
  ])
})

const work = (steps: ReadonlyArray<WorkStep>) =>
  ({ _tag: 'Work', sequence: 2, steps, open: true, startedAt: null, finishedAt: null }) as const

test('advances the latest Zen sequence only for content that Zen shows', () => {
  const shown = [text(1, 'User', 'Inspect.'), work([{ ...tool, sequence: 3, status: 'Failed' }])]

  const hidden = [
    ...shown.slice(0, 1),
    work([
      { ...tool, sequence: 3, status: 'Failed' },
      { ...tool, sequence: 5, status: 'Completed' },
    ]),
    text(6, 'Assistant', 'Looking.'),
  ]

  const running = { status: 'Running' } as const

  expect(zenProgress({ ...running, timeline: shown }).sequence).toBe(3)

  expect(zenProgress({ ...running, timeline: hidden }).sequence).toBe(3)

  expect(
    zenProgress({
      ...running,
      timeline: [...hidden, { ...text(7, 'Assistant', 'Done.'), final: true }],
    }).sequence,
  ).toBe(7)
})

test('changes the Zen progress when a tail notice appears without a new entry', () => {
  const timeline = [text(1, 'User', 'Inspect.'), text(2, 'Assistant', 'Looking.')]

  expect(zenProgress({ status: 'Failed', timeline })).not.toEqual(
    zenProgress({ status: 'Running', timeline }),
  )
})

test('keeps the pending worker prompt visible without duplicating the coordinator question card', () => {
  const waiting = {
    status: 'Waiting',
    pendingQuestion: {
      toolCallId: ToolCallId.make('ask'),
      runId: RunId.make('waiting'),
      questions: [legacyQuestion('Color?', ['Red', 'Blue'])],
    },
  } as const

  const question = {
    ...tool,
    kind: 'Question',
    sequence: 3,
    target: 'Color?',
    status: 'Waiting',
  } as const

  expect(zenWorkNotices([question], waiting)).toEqual([])

  expect(zenTailNotice({ ...waiting, timeline: [] })).toBeUndefined()

  expect(zenTailNotice({ ...waiting, coordinator: ThreadId.make('parent'), timeline: [] })).toBe(
    'Waiting for the coordinator: Color? Red Blue',
  )
})

test('reports an unobserved run only when the current turn lacks a stop notice', () => {
  const failed = { status: 'Failed' } as const

  expect(
    zenTailNotice({
      ...failed,
      timeline: [{ ...text(1, 'Assistant', 'Still looking.'), final: true }],
    }),
  ).toBe('The run stopped before it finished.')

  expect(
    zenTailNotice({ ...failed, timeline: [{ _tag: 'RunStopped', sequence: 2, cause: 'Failed' }] }),
  ).toBeUndefined()
})
