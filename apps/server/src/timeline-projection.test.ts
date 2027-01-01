import { expect, test } from 'bun:test'

import { ObjectiveId } from '@harness/contracts/board'
import {
  CellId,
  InputId,
  NoticeId,
  ResponseId,
  RunId,
  ThreadId,
  ToolCallId,
} from '@harness/contracts/ids'
import { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { diffTimeline, patchTimeline } from '@harness/contracts/timeline-patch'
import { Schema } from 'effect'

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

const recorded = (saved: ReadonlyArray<ThreadEventData>) =>
  Schema.decodeUnknownSync(Schema.Array(ThreadEvent))(
    saved.map((event, index) => ({ ...event, sequence: index + 1, recordedAt: null })),
  )

test('each appended event projects the same timeline as a full read', () => {
  const project = makeTimelineProjection()

  for (let end = 0; end <= events.length; end++) {
    const history = events.slice(0, end)

    expect(project(history)).toEqual(projectWork(history))
  }
})

test('an unread notice stays in the timeline after the runs around it are sealed', () => {
  const fields = {
    notice: NoticeId.make('hold'),
    source: ThreadId.make('lead'),
    text: 'Hold.',
  }

  const saved: ReadonlyArray<ThreadEventData> = [
    ...turn(firstRun, 'First'),
    ...answer(firstRun),
    { _tag: 'ThreadNoticeQueued', ...fields },
    ...turn(secondRun, 'Second'),
    ...answer(secondRun),
    ...turn(thirdRun, 'Third'),
    { _tag: 'ThreadNoticeRead', runId: thirdRun, ...fields, sentAt: null },
  ]

  const history = recorded(saved)

  const project = makeTimelineProjection()

  const notices = (end: number) =>
    project(history.slice(0, end)).timeline.filter((entry) => entry._tag === 'ThreadNotice')

  for (const end of [6, 8, 11, 13]) {
    expect(notices(end)).toMatchObject([{ notice: 'hold', queued: true }])
  }

  expect(notices(14)).toHaveLength(1)
  expect(notices(14)[0]).not.toHaveProperty('queued')
})

test('waiting input and notices stay in the order in which they arrived', () => {
  const lead = ThreadId.make('lead')

  const notice = (id: string) =>
    ({ _tag: 'ThreadNoticeQueued', notice: NoticeId.make(id), source: lead, text: id }) as const

  const saved: ReadonlyArray<ThreadEventData> = [
    ...turn(firstRun, 'First'),
    notice('hold'),
    {
      _tag: 'InputQueued',
      inputId: InputId.make('check'),
      text: 'Check it.',
      origin: { thread: lead, request: InputId.make('check'), kind: 'Request' },
      delivery: 'FollowUp',
      attachments: [],
      mentions: [],
    },
    notice('release'),
  ]

  const history = recorded(saved)

  expect(makeTimelineProjection()(history).timeline.slice(-3)).toMatchObject([
    { _tag: 'ThreadNotice', notice: 'hold', queued: true },
    { _tag: 'Message', role: 'Agent', text: 'Check it.', queued: true },
    { _tag: 'ThreadNotice', notice: 'release', queued: true },
  ])
})

test('a request names what its recipient waits for only while that wait lasts', () => {
  const request = InputId.make('check')
  const target = ThreadId.make('client')
  const targetRun = RunId.make('target-run')

  const progress = {
    _tag: 'ThreadRequestProgress',
    request,
    targetRun,
    status: 'running',
  } as const

  const saved: ReadonlyArray<ThreadEventData> = [
    ...turn(firstRun, 'Verify'),
    {
      _tag: 'ThreadRequested',
      runId: firstRun,
      toolCallId: script,
      request,
      target,
      text: 'Check',
      notify: true,
    },
    ...answer(firstRun),
    ...turn(secondRun, 'Continue'),
    { ...progress, waitingFor: ['Deploy'] },
    ...answer(secondRun),
    ...turn(thirdRun, 'Continue again'),
    progress,
  ]

  const history = recorded(saved)

  const project = makeTimelineProjection()

  const row = (end: number) =>
    project(history.slice(0, end)).timeline.find((entry) => entry._tag === 'ThreadRequest')

  const waiting = saved.findIndex((event) => event._tag === 'ThreadRequestProgress') + 1

  expect(row(waiting)).toMatchObject({ status: 'running', waitingFor: ['Deploy'] })
  expect(row(saved.length - 1)).toMatchObject({ waitingFor: ['Deploy'] })
  expect(row(saved.length)).toMatchObject({ status: 'running' })
  expect(row(saved.length)).not.toHaveProperty('waitingFor')
})

test('late progress and closure patch only the original request across compaction and sealed runs', () => {
  const target = ThreadId.make('client')
  const request = InputId.make('check')
  const another = InputId.make('review')
  const targetRun = RunId.make('target-run')
  const progress = { _tag: 'ThreadRequestProgress', request, targetRun } as const

  const events: ReadonlyArray<ThreadEventData> = [
    ...turn(firstRun, 'Verify'),
    {
      _tag: 'ThreadRequested',
      runId: firstRun,
      toolCallId: script,
      request,
      target,
      text: 'Check',
      notify: true,
    },
    {
      _tag: 'ThreadRequested',
      runId: firstRun,
      toolCallId: check,
      request: another,
      target,
      text: 'Review',
      notify: false,
    },
    ...answer(firstRun),
    ...turn(secondRun, 'Continue'),
    {
      _tag: 'HistoryCompacted',
      runId: secondRun,
      reason: 'Trigger',
      firstKept: 8,
      summary: 'Previous work',
      excerpts: [],
      dropped: 7,
    },
    { ...progress, status: 'running' },
    ...answer(secondRun),
    ...turn(thirdRun, 'New run'),
    { ...progress, status: 'waiting' },
    {
      _tag: 'ThreadRequestClosed',
      request,
      status: 'completed',
      answer: 'Private answer',
      targetRun,
    },
    { ...progress, status: 'running' },
    { _tag: 'ThreadRequestClosed', request: another, status: 'failed', reason: 'BranchMissing' },
    ...answer(thirdRun),
    ...turn(RunId.make('fourth'), 'After closure'),
    { ...progress, status: 'waiting' },
  ]

  const history = recorded(events)

  const project = makeTimelineProjection()
  const base = project(history.slice(0, 10)).timeline
  const running = project(history.slice(0, 11)).timeline
  const sealed = project(history.slice(0, 16)).timeline
  const waiting = project(history.slice(0, 17)).timeline
  const updated = project(history.slice(0, 18)).timeline

  const row = {
    _tag: 'ThreadRequest',
    sequence: 3,
    request,
    target,
    text: 'Check',
    sentAt: null,
  } as const

  expect(base[1]).toEqual({ ...row, status: 'queued' })

  expect(sealed[1]).toEqual({ ...row, status: 'running' })

  for (const [before, after, status] of [
    [base, running, 'running'],
    [sealed, waiting, 'waiting'],
    [waiting, updated, 'completed'],
  ] as const) {
    const patch = diffTimeline(before, after)

    expect(patch).toEqual([{ _tag: 'Entries', at: 1, remove: 1, insert: [{ ...row, status }] }])
    expect(patchTimeline(before, patch)).toEqual(after)
  }

  expect(updated[2]).toEqual({
    _tag: 'ThreadRequest',
    sequence: 4,
    request: another,
    target,
    text: 'Review',
    sentAt: null,
    status: 'queued',
  })

  expect(project(history.slice(0, 19)).timeline).toEqual(updated)

  const afterClosure = project(history.slice(0, -1))

  const final = project(history)

  expect(final.timeline).toEqual(afterClosure.timeline)

  expect(final.timeline[2]).toMatchObject({
    request: another,
    status: 'failed',
    reason: 'BranchMissing',
  })

  expect(final).toEqual(projectWork(history))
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

const report: ThreadEventData = {
  _tag: 'BoardReportDelivered',
  objective: ObjectiveId.make('import'),
  revision: 8,
  deliveryId: 'delivery',
  text: 'The import **skips** empty rows.',
}

const reportEntry = {
  _tag: 'Message',
  role: 'Assistant',
  text: 'The import **skips** empty rows.',
  report: true,
} as const

const called = (runId: RunId, name: string): ReadonlyArray<ThreadEventData> => {
  const toolCallId = ToolCallId.make(`${runId}-${name}`)

  return [
    {
      _tag: 'ItemCompleted',
      runId,
      responseId: ResponseId.make(`${runId}-${name}`),
      item: { _tag: 'ToolCall', toolCallId, name, arguments: {} },
    },
    { _tag: 'ToolCallStarted', runId, toolCallId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: '{"objective":"import","revision":8}' },
    },
  ]
}

const reviewed: ReadonlyArray<ThreadEventData> = [
  ...turn(firstRun, 'First'),
  ...called(firstRun, 'review_board'),
]

const readEach = (saved: ReadonlyArray<ThreadEventData>) => {
  const project = makeTimelineProjection()
  const history = recorded(saved)

  for (let end = 1; end < history.length; end++) {
    expect(project(history.slice(0, end))).toEqual(projectWork(history.slice(0, end)))
  }

  return project(history)
}

test('a Board report leaves the parked work of an open run unfinished', () => {
  const parked: ReadonlyArray<ThreadEventData> = [
    ...turn(firstRun, 'First'),
    {
      _tag: 'ItemCompleted',
      runId: firstRun,
      responseId: ResponseId.make('projection-call'),
      item: { _tag: 'ToolCall', toolCallId: check, name: 'read', arguments: { path: 'a' } },
    },
    { _tag: 'ToolCallStarted', runId: firstRun, toolCallId: check },
  ]

  const before = readEach(parked)
  const after = readEach([...parked, report])

  expect(before.timeline.at(-1)).toMatchObject({ _tag: 'Work', open: true, finishedAt: null })

  expect(after).toEqual({
    ...before,
    timeline: [...before.timeline, { ...reportEntry, sequence: 5, sentAt: null }],
  })
})

test('a Board report settles its turn only after a run that ended without a failure', () => {
  const ended: ReadonlyArray<ThreadEventData> = [...reviewed, { _tag: 'RunEnded', runId: firstRun }]

  const failed: ReadonlyArray<ThreadEventData> = [
    ...turn(secondRun, 'Second'),
    {
      _tag: 'RunEnded',
      runId: secondRun,
      failure: { reason: 'StreamFailed', message: 'Stream failed' },
    },
  ]

  const { timeline, runUsage } = readEach([...ended, report, ...failed, report])

  expect(timeline.filter((entry) => entry._tag === 'Message' && entry.report)).toEqual([
    { ...reportEntry, sequence: 7, final: true, sentAt: null },
    { ...reportEntry, sequence: 11, sentAt: null },
  ])

  expect(runUsage).toEqual(readEach([...ended, ...failed]).runUsage)
})

const reports = ({ timeline }: ReturnType<typeof projectWork>) =>
  timeline.filter((entry) => entry._tag === 'Message' && entry.role === 'Assistant')

test('a late Board report is not the answer of a later run that only read the Board', () => {
  const late: ReadonlyArray<ThreadEventData> = [
    ...reviewed,
    { _tag: 'RunEnded', runId: firstRun },
    ...turn(secondRun, 'Second'),
    ...called(secondRun, 'board'),
    { _tag: 'RunEnded', runId: secondRun },
    report,
  ]

  const expected = [{ ...reportEntry, sequence: 13, sentAt: null }]

  expect(reports(projectWork(recorded(late)))).toEqual(expected)
  expect(reports(readEach(late))).toEqual(expected)
})

test.each([
  ['cleanly', undefined, { final: true }],
  ['with a failure', { reason: 'StreamFailed', message: 'Lost.' }, {}],
] as const)(
  'a Board report saved before its recovered run ends %s settles with that run',
  (_, failure, settled) => {
    const recovered: ReadonlyArray<ThreadEventData> = [
      ...reviewed,
      report,
      { _tag: 'RunEnded', runId: firstRun, ...(failure && { failure }) },
    ]

    const expected = [{ ...reportEntry, sequence: 6, sentAt: null, ...settled }]

    expect(reports(projectWork(recorded(recovered)))).toEqual(expected)
    expect(reports(readEach(recovered))).toEqual(expected)
  },
)

const stopsAndQueued = (saved: ReadonlyArray<ThreadEventData>) =>
  readEach(saved).timeline.flatMap((entry) => {
    if (entry._tag === 'RunStopped') {
      return [entry.cause]
    }

    return entry._tag === 'Message' && entry.queued ? [entry.text] : []
  })

test('a Board report during a pause keeps one stop and the messages that wait for the resume', () => {
  const failure = { reason: 'StreamFailed', message: 'Lost.' } as const
  const started = turn(firstRun, 'First')

  const limited: ReadonlyArray<ThreadEventData> = [
    ...started,
    { _tag: 'RunPaused', runId: firstRun, reason: 'UsageLimitReached', message: 'Limited.' },
  ]

  expect(
    stopsAndQueued([
      ...started,
      { _tag: 'RunPaused', runId: firstRun, ...failure },
      report,
      { _tag: 'RunEnded', runId: firstRun, failure },
    ]),
  ).toEqual(['Failed'])

  expect(stopsAndQueued([...limited, report, { _tag: 'RunCancelled', runId: firstRun }])).toEqual([
    'Paused',
  ])

  expect(
    stopsAndQueued([...limited, ...turn(secondRun, 'Then check.').slice(0, 1), report]),
  ).toEqual(['Paused', 'Then check.'])
})
