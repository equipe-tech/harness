import { expect, test } from 'bun:test'

import {
  CellId,
  InputId,
  NoticeId,
  ResponseId,
  RunId,
  ToolCallId,
  ThreadId,
} from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import type { Schema } from 'effect'

import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { projectWork } from './timeline.ts'

const runId = RunId.make('timeline-run')
const responseId = ResponseId.make('timeline-response')
const cellId = CellId.make('timeline-cell')

const history = (events: ReadonlyArray<ThreadEventData>) =>
  events.map((event, index): ThreadEvent => ({
    ...event,
    sequence: index + 1,
    recordedAt: (index + 1) * 100,
  }))

const input: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'InputQueued',
    attachments: [],
    mentions: [],
    inputId: InputId.make('timeline-input'),
    text: 'Fix the rounding.',
    delivery: 'Interrupt',
  },
  { _tag: 'InputAccepted', runId, inputId: InputId.make('timeline-input') },
]

test('keeps the sender on a queued agent outcome until acceptance or withdrawal', () => {
  const origin = {
    thread: ThreadId.make('client'),
    request: InputId.make('review'),
    kind: 'Outcome',
  } as const

  const inputId = InputId.make('notification')
  const text = 'Contract checked.'

  const queued = {
    _tag: 'InputQueued',
    inputId,
    origin,
    text,
    attachments: [],
    mentions: [],
    delivery: 'FollowUp',
  } as const

  const message = { _tag: 'Message', inputId, text, role: 'Agent', origin } as const

  expect(projectWork(history([queued])).timeline).toEqual([
    { ...message, sequence: 1, sentAt: 100, queued: true },
  ])

  expect(
    projectWork(history([queued, { _tag: 'InputAccepted', inputId, runId }])).timeline,
  ).toEqual([{ ...message, sequence: 2, sentAt: 200 }])

  expect(projectWork(history([queued, { _tag: 'InputWithdrawn', inputId }])).timeline).toEqual([])
})

const interrupt = (inputId: InputId): ThreadEventData => ({
  _tag: 'InputQueued',
  attachments: [],
  mentions: [],
  inputId,
  text: 'Also check the tax.',
  delivery: 'Interrupt',
})

const call = (id: string, name: string, args: Schema.Json): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId,
  item: { _tag: 'ToolCall', toolCallId: ToolCallId.make(id), name, arguments: args },
})

const started = (id: string): ThreadEventData => ({
  _tag: 'ToolCallStarted',
  runId,
  toolCallId: ToolCallId.make(id),
})

const finished = (id: string, outcome: ToolOutcome) => ({
  _tag: 'ToolCallFinished' as const,
  runId,
  toolCallId: ToolCallId.make(id),
  outcome,
})

const completed: ToolOutcome = { _tag: 'Completed', content: 'done' }

const responseEnd = (id: ResponseId): ThreadEventData => ({
  _tag: 'ResponseEnded',
  runId,
  responseId: id,
  model: 'gpt-6.2-sol',
  usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 20,
})

const assistantText = (id: ResponseId, text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId,
  responseId: id,
  item: { _tag: 'AssistantText', text },
})

test('marks every text item of the last response only after its own run succeeds', () => {
  const answer = ResponseId.make('answer')
  const otherRun = RunId.make('other-run')

  const responses: ReadonlyArray<ThreadEventData> = [
    assistantText(responseId, 'Checking.'),
    responseEnd(responseId),
    ...input,
    assistantText(answer, 'First part.'),
    assistantText(answer, 'Second part.'),
    responseEnd(answer),
    { _tag: 'ProviderAccountChanged', runId },
  ]

  const messages = (...tail: ReadonlyArray<ThreadEventData>) =>
    projectWork(history([...responses, ...tail])).timeline.flatMap((entry) =>
      entry._tag === 'Message' && entry.role === 'Assistant' ? [[entry.text, entry.final]] : [],
    )

  const unmarked = [
    ['Checking.', undefined],
    ['First part.', undefined],
    ['Second part.', undefined],
  ]

  expect(messages()).toEqual(unmarked)
  expect(messages({ _tag: 'RunCancelled', runId })).toEqual(unmarked)

  expect(
    messages({ _tag: 'RunEnded', runId, failure: { reason: 'StreamFailed', message: 'Lost.' } }),
  ).toEqual(unmarked)

  expect(messages({ _tag: 'RunEnded', runId: otherRun })).toEqual(unmarked)

  expect(messages(responseEnd(ResponseId.make('empty')), { _tag: 'RunEnded', runId })).toEqual(
    unmarked,
  )

  expect(messages({ _tag: 'RunEnded', runId })).toEqual([
    ['Checking.', undefined],
    ['First part.', true],
    ['Second part.', true],
  ])
})

test('groups the reasoning and tool calls between two messages into one closed work block', () => {
  const timeline = projectWork(
    history([
      ...input,
      {
        _tag: 'ItemCompleted',
        runId,
        responseId,
        item: {
          _tag: 'Reasoning',
          text: 'The total rounds per line.',
          signature: { model: 'claude-opus-5-5', value: 'provider-signature' },
        },
      },
      call('read-invoices', 'read', { path: 'src/invoices.ts', limit: 40 }),
      started('read-invoices'),
      finished('read-invoices', completed),
      assistantText(responseId, 'It rounds once now.'),
      { _tag: 'RunEnded', runId },
    ]),
  ).timeline

  expect(timeline).toEqual([
    {
      _tag: 'Message',
      sequence: 2,
      role: 'User',
      inputId: InputId.make('timeline-input'),
      text: 'Fix the rounding.',
      sentAt: 200,
    },
    {
      _tag: 'Work',
      sequence: 3,
      open: false,
      startedAt: 200,
      finishedAt: 700,
      steps: [
        { _tag: 'Thought', sequence: 3, text: 'The total rounds per line.' },
        {
          _tag: 'Tool',
          sequence: 5,
          kind: 'Read',
          name: 'read',
          target: 'src/invoices.ts',
          status: 'Completed',
          startedAt: 500,
          finishedAt: 600,
        },
      ],
    },
    {
      _tag: 'Message',
      sequence: 7,
      role: 'Assistant',
      forkable: true,
      text: 'It rounds once now.',
      sentAt: 700,
    },
  ])
})

const nested = (
  id: string,
  name: string,
  args: Schema.Json,
): readonly [ThreadEventData, ThreadEventData] => [
  {
    _tag: 'ToolCallStarted',
    runId,
    toolCallId: ToolCallId.make(id),
    nested: { cellId, line: 1, name, arguments: args },
  },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: ToolCallId.make(id),
    outcome: completed,
    nested: { cellId, line: 1 },
  },
]

const openedCell: ReadonlyArray<ThreadEventData> = [
  ...input,
  call('script', 'exec', 'await tools.search({ pattern: "round" })'),
  started('script'),
  { _tag: 'CellStarted', runId, cellId, toolCallId: ToolCallId.make('script') },
]

const cell = (outcome: ToolOutcome): ReadonlyArray<ThreadEventData> => [
  ...openedCell,
  ...nested('search-round', 'search', { pattern: 'round' }),
  { _tag: 'CellEnded', runId, cellId, status: 'Completed' },
  finished('script', outcome),
]

const steps = (events: ReadonlyArray<ThreadEventData>) =>
  projectWork(history(events)).timeline.flatMap((entry) =>
    entry._tag === 'Work'
      ? entry.steps.flatMap((step) => (step._tag === 'Tool' ? [[step.kind, step.status]] : []))
      : [],
  )

test('keeps a failed exec call above the nested tool calls of its cell', () => {
  expect(steps(cell({ _tag: 'Failed', message: 'Script failed on line 2.' }))).toEqual([
    ['Script', 'Failed'],
    ['Search', 'Completed'],
  ])
})

test('finishes a nested tool call above the message that interrupted its cell', () => {
  const [searchStarted, searchFinished] = nested('search-round', 'search', { pattern: 'round' })

  const timeline = projectWork(
    history([
      ...openedCell,
      searchStarted,
      finished('script', { _tag: 'Completed', content: `Script running with cell ID ${cellId}` }),
      interrupt(InputId.make('timeline-interrupt')),
      { _tag: 'InputAccepted', runId, inputId: InputId.make('timeline-interrupt') },
      searchFinished,
    ]),
  ).timeline

  expect(
    timeline.map((entry) =>
      entry._tag === 'Work'
        ? entry.steps.map((step) => (step._tag === 'Tool' ? [step.kind, step.status] : []))
        : entry._tag,
    ),
  ).toEqual(['Message', [['Search', 'Completed']], 'Message'])
})

test('reports a cell as running between its nested tool calls, without a row for its exec call', () => {
  const { timeline, runningTools } = projectWork(
    history([...openedCell, ...nested('search-round', 'search', { pattern: 'round' })]),
  )

  expect([
    timeline.flatMap((entry) =>
      entry._tag === 'Work'
        ? entry.steps.map((step) => (step._tag === 'Tool' ? step.kind : step._tag))
        : [],
    ),
    runningTools,
  ]).toEqual([['Search'], ['Script']])
})

test('keeps a yielded cell running, then shows how the cell ended instead of its wait call', () => {
  const yielded: ReadonlyArray<ThreadEventData> = [
    ...openedCell,
    finished('script', { _tag: 'Completed', content: `Script running with cell ID ${cellId}` }),
  ]

  const terminated: ReadonlyArray<ThreadEventData> = [
    ...yielded,
    call('collect', 'wait', { cell_id: cellId, terminate: true }),
    started('collect'),
    { _tag: 'CellEnded', runId, cellId, status: 'Interrupted' },
    finished('collect', { _tag: 'Completed', content: 'Script stopped.' }),
  ]

  expect([steps(yielded), steps(terminated)]).toEqual([
    [['Script', 'Running']],
    [['Script', 'Interrupted']],
  ])
})

test('distinguishes lost output from an interrupted execution and shows a failed historical wait', () => {
  const source = CellId.make('source')
  const replay = CellId.make('historical')

  const events: ReadonlyArray<ThreadEventData> = [
    ...openedCell,
    { _tag: 'CellEnded', runId, cellId, status: 'Completed' },
    finished('script', { _tag: 'Completed', content: 'partial' }),
    { _tag: 'CellOutputLost', runId, cellId, status: 'Completed' },
    call('source', 'exec', 'await tools.read({ path: "old" })'),
    started('source'),
    { _tag: 'CellStarted', runId, cellId: source, toolCallId: ToolCallId.make('source') },
    { _tag: 'CellEnded', runId, cellId: source, status: 'InterruptedByRestart' },
    call('again', 'wait', { cell_id: source, replay_code: 'throw Error()' }),
    started('again'),
    {
      _tag: 'CellStarted',
      runId,
      cellId: replay,
      replayOf: source,
      toolCallId: ToolCallId.make('again'),
    },
    { _tag: 'CellEnded', runId, cellId: replay, status: 'Failed' },
    finished('again', { _tag: 'Failed', message: 'Script failed.' }),
  ]

  expect(steps(events)).toEqual([
    ['Script', 'Completed'],
    ['Script', 'Interrupted'],
    ['Script', 'Failed'],
  ])
})

const exit = (exit_code: number) => ({ exit_code, output: 'Process exited with code 1' })

test('marks a command that exits with an error code as failed', () => {
  expect(
    steps([
      ...input,
      call('run-tests', 'exec_command', { cmd: 'bun test' }),
      started('run-tests'),
      finished('run-tests', { _tag: 'Completed', content: exit(1) }),
      call('run-lint', 'exec_command', { cmd: 'bun lint' }),
      started('run-lint'),
      finished('run-lint', { _tag: 'Completed', content: exit(2) }),
      call('poll', 'write_stdin', { session_id: 1 }),
      started('poll'),
      finished('poll', { _tag: 'Completed', content: exit(1) }),
      call('run-echo', 'exec_command', { cmd: 'echo "Process exited with code 1"' }),
      started('run-echo'),
      finished('run-echo', { _tag: 'Completed', content: exit(0) }),
    ]),
  ).toEqual([
    ['Command', 'Failed'],
    ['Command', 'Failed'],
    ['CommandSession', 'Failed'],
    ['Command', 'Completed'],
  ])
})

test('names a tool call that restart retired before it started', () => {
  const [, work] = projectWork(
    history([
      ...input,
      call('patch', 'apply_patch', { input: '*** Begin Patch' }),
      finished('patch', { _tag: 'NotRunAfterRestart' }),
    ]),
  ).timeline

  expect(work).toMatchObject({
    steps: [{ name: 'apply_patch', kind: 'Edit', status: 'Interrupted', startedAt: null }],
  })
})

test('shows one clipped line as the target of a tool call, and never a command line or a script', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/invoices.ts',
    '@@',
    '-  return round(line) + tax',
    '+  return round(line + tax)',
    '*** Add File: src/rounding.md',
    '+Round once, after tax.',
    '*** End Patch',
  ].join('\n')

  const [, work] = projectWork(
    history([
      ...input,
      call('fetch', 'exec_command', { cmd: 'curl -H "Authorization: Bearer token" api.test' }),
      started('fetch'),
      call('list', 'files', { glob: 'src/**\n  /*.ts' }),
      started('list'),
      call('find', 'search', { pattern: 'round'.padEnd(200, 'a'), path: 'src' }),
      started('find'),
      call('patch', 'apply_patch', { input: patch }),
      started('patch'),
      call('script', 'exec', 'await tools.read({ path: "secrets.env" })'),
      started('script'),
    ]),
  ).timeline

  expect(
    work?._tag === 'Work' &&
      work.steps.map((step) => (step._tag === 'Tool' ? [step.target, step.changes] : [])),
  ).toEqual([
    ['', undefined],
    ['src/** /*.ts', undefined],
    [`${'round'.padEnd(159, 'a')}…`, undefined],
    ['src/invoices.ts, src/rounding.md', { added: 2, removed: 1 }],
    ['', undefined],
  ])
})

test('keeps work open across a background completion until the user answers', () => {
  const toolCallId = ToolCallId.make('ask-rounding')

  const questions = [
    { question: 'Where should I round?', field: 'ShortText', options: [] },
  ] as const

  const waiting: ReadonlyArray<ThreadEventData> = [
    ...input,
    call(toolCallId, 'ask', { questions }),
    started(toolCallId),
    responseEnd(responseId),
    { _tag: 'QuestionAsked', runId, toolCallId, questions },
    {
      _tag: 'CommandSessionClosed',
      runId,
      sessionId: 1,
      reason: 'Exited',
      background: {
        name: 'Tests',
        completion: 'notify',
        status: 'completed',
        finishedAt: 650,
        exitCode: 0,
      },
    },
  ]

  expect(projectWork(history(waiting)).timeline.slice(1)).toMatchObject([
    {
      _tag: 'Work',
      open: true,
      startedAt: 200,
      finishedAt: null,
      steps: [{ kind: 'Question', status: 'Waiting' }],
    },
    { _tag: 'BackgroundFinished', sequence: 7, name: 'Tests', status: 'completed', exitCode: 0 },
  ])

  const answered = history([
    ...waiting,
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId,
      inputId: InputId.make('rounding-answer'),
      text: 'The total.',
    },
    finished(toolCallId, completed),
  ])

  expect(projectWork(answered).timeline[1]).toMatchObject({
    _tag: 'Work',
    open: false,
    startedAt: 200,
    finishedAt: 800,
  })

  expect(projectWork(answered).timeline.at(-1)).toMatchObject({ _tag: 'Answer', at: 800 })
})

test('closes the work block and records the reason when the run pauses', () => {
  const timeline = projectWork(
    history([
      ...input,
      {
        _tag: 'ResponseRetryScheduled',
        runId,
        responseId,
        reason: 'RateLimited',
        attempt: 1,
        retryAt: 5000,
      },
      { _tag: 'RunPaused', runId, reason: 'UsageLimitReached', message: 'Limit reached.' },
    ]),
  ).timeline

  expect(timeline.slice(1)).toEqual([
    {
      _tag: 'Work',
      sequence: 3,
      open: false,
      startedAt: 200,
      finishedAt: 400,
      steps: [{ _tag: 'Retry', sequence: 3, reason: 'RateLimited', attempt: 1, retryAt: 5000 }],
    },
    { _tag: 'RunStopped', sequence: 4, cause: 'Paused', reason: 'UsageLimitReached', at: 400 },
  ])
})

const stops = (...events: ReadonlyArray<ThreadEventData>) =>
  projectWork(history(events)).timeline.filter((entry) => entry._tag === 'RunStopped')

test('shows one failed stop for a settled pause but keeps failures separated by a resume', () => {
  const failure = { reason: 'StreamFailed', message: 'Lost.' } as const
  const pause = { _tag: 'RunPaused', runId, ...failure } as const
  const end = { _tag: 'RunEnded', runId, failure } as const

  expect(stops(pause, end)).toEqual([
    { _tag: 'RunStopped', sequence: 2, cause: 'Failed', reason: 'StreamFailed', at: 200 },
  ])

  expect(stops(pause, ...input, end)).toEqual([
    { _tag: 'RunStopped', sequence: 1, cause: 'Paused', reason: 'StreamFailed', at: 100 },
    { _tag: 'RunStopped', sequence: 4, cause: 'Failed', reason: 'StreamFailed', at: 400 },
  ])

  expect(
    stops(pause, { _tag: 'CommandSessionClosed', runId, sessionId: 1, reason: 'Lost' }, end),
  ).toEqual([{ _tag: 'RunStopped', sequence: 3, cause: 'Failed', reason: 'StreamFailed', at: 300 }])

  expect(
    stops(
      pause,
      {
        _tag: 'ThreadNoticeQueued',
        notice: NoticeId.make('hold'),
        source: ThreadId.make('lead'),
        text: 'Hold.',
      },
      end,
    ),
  ).toEqual([{ _tag: 'RunStopped', sequence: 3, cause: 'Failed', reason: 'StreamFailed', at: 300 }])
})

test('marks only an input that joins a run which already accepted one', () => {
  const steering = InputId.make('timeline-steering')
  const later = InputId.make('timeline-later')
  const nextRun = RunId.make('timeline-next-run')

  const { timeline } = projectWork(
    history([
      ...input,
      interrupt(steering),
      { _tag: 'InputAccepted', runId, inputId: steering },
      { _tag: 'RunEnded', runId },
      interrupt(later),
      { _tag: 'InputAccepted', runId: nextRun, inputId: later },
    ]),
  )

  expect(timeline.map((entry) => entry._tag === 'Message' && (entry.joined ?? false))).toEqual([
    false,
    true,
    false,
  ])
})

test('shows a message sent during a run as queued until the run accepts it, even after a stop', () => {
  const steering = InputId.make('timeline-steering')
  const sent = { _tag: 'Message', role: 'User', inputId: steering }

  const last = (...events: ReadonlyArray<ThreadEventData>) =>
    projectWork(history([...input, interrupt(steering), ...events])).timeline.at(-1)

  expect(last()).toMatchObject({ ...sent, queued: true })
  expect(last({ _tag: 'RunCancelled', runId })).toMatchObject({ ...sent, queued: true })

  const accepted = last({ _tag: 'InputAccepted', runId, inputId: steering })

  expect(accepted).toMatchObject({ ...sent, joined: true })
  expect(accepted).not.toHaveProperty('queued')
  expect(projectWork(history([interrupt(steering)])).timeline).toEqual([])
})

test('shows a continuation as a marker instead of an empty user message', () => {
  const continuation = InputId.make('timeline-continuation')
  const nextRun = RunId.make('timeline-next-run')

  const timeline = projectWork(
    history([
      ...input,
      { _tag: 'RunCancelled', runId },
      {
        _tag: 'InputQueued',
        attachments: [],
        mentions: [],
        inputId: continuation,
        text: '',
        delivery: 'Interrupt',
        continuation: true,
      },
      { _tag: 'InputAccepted', runId: nextRun, inputId: continuation },
      call('read-again', 'read', { path: 'src/invoices.ts' }),
      started('read-again'),
    ]),
  ).timeline

  expect(timeline.slice(1).map((entry) => entry._tag)).toEqual([
    'RunStopped',
    'RunContinued',
    'Work',
  ])

  expect(timeline[2]).toEqual({ _tag: 'RunContinued', sequence: 5, at: 500 })
  expect(timeline[3]).toMatchObject({ startedAt: 500 })
})

test('sends a stop_worker call as a named Other step that older clients can read', () => {
  const worker = ThreadId.make('timeline-worker')
  const delegate = ToolCallId.make('delegate-call')

  const running: ReadonlyArray<ThreadEventData> = [
    ...input,
    call('delegate-call', 'delegate', { task: 'Count the files.' }),
    { _tag: 'TaskDelegated', runId, toolCallId: delegate, worker, task: 'Count the files.' },
    call('stop-call', 'stop_worker', { worker }),
    started('stop-call'),
  ]

  const stopped: ReadonlyArray<ThreadEventData> = [
    ...running,
    { _tag: 'TaskFinished', runId, toolCallId: delegate },
    finished('delegate-call', { _tag: 'Cancelled' }),
    finished('stop-call', { _tag: 'Completed', content: 'Stop requested.' }),
  ]

  expect(projectWork(history(running)).runningTools).toEqual(['Task', 'Other'])

  expect(projectWork(history(stopped)).timeline.at(-1)).toMatchObject({
    steps: [
      { kind: 'Task', name: 'delegate', status: 'Cancelled' },
      { kind: 'Other', name: 'stop_worker', target: '', status: 'Completed' },
    ],
  })
})

test('keeps the previews of the chosen options on their question after a skip', () => {
  const toolCallId = ToolCallId.make('previewed')

  const { timeline } = projectWork(
    history([
      ...input,
      {
        _tag: 'QuestionAsked',
        runId,
        toolCallId,
        questions: [
          {
            question: 'Which gray?',
            field: 'SingleChoice',
            options: [{ label: 'Default', preview: 'gray preview' }, { label: 'Other' }],
          },
          {
            question: 'Which blue?',
            field: 'SingleChoice',
            options: [
              { label: 'Default', preview: 'blue preview' },
              { label: 'Light', preview: 'light preview' },
            ],
          },
        ],
      },
      {
        _tag: 'QuestionAnswered',
        runId,
        toolCallId,
        inputId: InputId.make('previewed-answer'),
        text: 'Default',
        reply: { _tag: 'Answered', answers: [{ choices: [] }, { choices: ['Default'] }] },
      },
    ]),
  )

  expect(timeline.at(-1)).toMatchObject({ _tag: 'Answer', previews: [[], ['blue preview']] })
})

test('shows the images of a cell on the work that delivered them', () => {
  const { timeline } = projectWork(
    history([
      ...openedCell,
      {
        ...finished('script', completed),
        cellDelivery: { cellId, status: 'Collected', images: [imageAttachment] },
      },
    ]),
  )

  expect(timeline.at(-1)).toMatchObject({
    _tag: 'Work',
    images: [{ name: 'calibration.png', sequence: 6 }],
  })
})
