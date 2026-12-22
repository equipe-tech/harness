import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

import { makeTimelineProjection } from './timeline-projection.ts'
import { projectWork } from './timeline.ts'

const cellId = CellId.make('projection-cell')
const script = ToolCallId.make('projection-script')
const check = ToolCallId.make('projection-check')
const firstRun = RunId.make('projection-first')
const secondRun = RunId.make('projection-second')
const thirdRun = RunId.make('projection-third')

const turn = (runId: RunId, text: string): ReadonlyArray<ThreadEventData> => [
  {
    _tag: 'InputQueued',
    inputId: InputId.make(`${runId}-input`),
    text,
    delivery: 'Interrupt',
    attachments: [],
    mentions: [],
  },
  { _tag: 'InputAccepted', runId, inputId: InputId.make(`${runId}-input`) },
]

const answer = (runId: RunId): ReadonlyArray<ThreadEventData> => {
  const responseId = ResponseId.make(`${runId}-response`)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId,
      item: { _tag: 'AssistantText', text: `Answer ${runId}` },
    },
    {
      _tag: 'ResponseEnded',
      runId,
      responseId,
      model: 'fixture',
      usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 },
      promptCharacters: 20,
    },
    { _tag: 'RunEnded', runId },
  ]
}

const events: ReadonlyArray<ThreadEvent> = [
  ...turn(firstRun, 'First'),
  {
    _tag: 'ItemCompleted' as const,
    runId: firstRun,
    responseId: ResponseId.make('projection-call'),
    item: { _tag: 'ToolCall' as const, toolCallId: script, name: 'exec', arguments: '42' },
  },
  { _tag: 'ToolCallStarted' as const, runId: firstRun, toolCallId: script },
  { _tag: 'CellStarted' as const, runId: firstRun, cellId, toolCallId: script },
  {
    _tag: 'ToolCallFinished' as const,
    runId: firstRun,
    toolCallId: script,
    outcome: { _tag: 'Completed' as const, content: 'Script running' },
  },
  {
    _tag: 'ItemCompleted' as const,
    runId: firstRun,
    responseId: ResponseId.make('projection-call'),
    item: { _tag: 'ToolCall' as const, toolCallId: check, name: 'read', arguments: { path: 'a' } },
  },
  { _tag: 'ToolCallStarted' as const, runId: firstRun, toolCallId: check },
  ...answer(firstRun),
  ...turn(secondRun, 'Second'),
  {
    _tag: 'ToolCallFinished' as const,
    runId: firstRun,
    toolCallId: check,
    outcome: { _tag: 'Completed' as const, content: 'Read' },
  },
  ...answer(secondRun),
  { _tag: 'CellEnded' as const, runId: firstRun, cellId, status: 'Failed' as const },
  ...turn(thirdRun, 'Third'),
  ...answer(thirdRun),
].map((event, index) => ({ ...event, sequence: index + 1, recordedAt: (index + 1) * 100 }))

test('each appended event projects the same timeline as a full read', () => {
  const project = makeTimelineProjection()

  for (let end = 0; end <= events.length; end++) {
    const history = events.slice(0, end)

    expect(project(history)).toEqual(projectWork(history))
  }
})

test('a late cell end from a closed run still updates that run', () => {
  const project = makeTimelineProjection()
  const ended = events.findIndex((event) => event._tag === 'CellEnded')

  const scriptStatus = (end: number) =>
    project(events.slice(0, end)).timeline.flatMap((entry) =>
      entry._tag === 'Work'
        ? entry.steps.flatMap((step) => (step._tag === 'Tool' ? [step.status] : []))
        : [],
    )

  expect([scriptStatus(ended), scriptStatus(ended + 1)]).toEqual([
    ['Running', 'Completed'],
    ['Failed', 'Completed'],
  ])
})

test('a failed wait from a newer run stays hidden behind the tool of the sealed cell', () => {
  const wait = ToolCallId.make('projection-wait')

  const history = [
    ...turn(firstRun, 'First'),
    {
      _tag: 'ItemCompleted' as const,
      runId: firstRun,
      responseId: ResponseId.make('projection-call'),
      item: { _tag: 'ToolCall' as const, toolCallId: script, name: 'exec', arguments: '42' },
    },
    { _tag: 'ToolCallStarted' as const, runId: firstRun, toolCallId: script },
    { _tag: 'CellStarted' as const, runId: firstRun, cellId, toolCallId: script },
    { _tag: 'CellEnded' as const, runId: firstRun, cellId, status: 'Completed' as const },
    {
      _tag: 'ToolCallFinished' as const,
      runId: firstRun,
      toolCallId: script,
      outcome: { _tag: 'Completed' as const, content: '42' },
    },
    ...answer(firstRun),
    ...turn(secondRun, 'Second'),
    {
      _tag: 'ItemCompleted' as const,
      runId: secondRun,
      responseId: ResponseId.make('projection-wait'),
      item: {
        _tag: 'ToolCall' as const,
        toolCallId: wait,
        name: 'wait',
        arguments: { cell_id: cellId },
      },
    },
    { _tag: 'ToolCallStarted' as const, runId: secondRun, toolCallId: wait },
    {
      _tag: 'ToolCallFinished' as const,
      runId: secondRun,
      toolCallId: wait,
      outcome: { _tag: 'Failed' as const, message: 'Unknown cell.' },
    },
  ].map((event, index) => ({ ...event, sequence: index + 1, recordedAt: index }))

  const project = makeTimelineProjection()

  project(history.slice(0, -3))

  const tools = project(history).timeline.flatMap((entry) =>
    entry._tag === 'Work'
      ? entry.steps.flatMap((step) => (step._tag === 'Tool' ? [[step.name, step.status]] : []))
      : [],
  )

  expect(tools).toEqual([['exec', 'Completed']])
})

test('a shorter or replaced history never reuses the sealed runs', () => {
  const project = makeTimelineProjection()

  project(events)

  const replaced = events.map((event) =>
    event._tag === 'InputQueued' ? { ...event, text: 'Edited' } : event,
  )

  const prompts = (history: ReadonlyArray<ThreadEvent>) =>
    project(history).timeline.flatMap((entry) =>
      entry._tag === 'Message' && entry.role === 'User' ? [entry.text] : [],
    )

  expect([prompts(events.slice(0, 2)), prompts(replaced)]).toEqual([
    ['First'],
    ['Edited', 'Edited', 'Edited'],
  ])
})
