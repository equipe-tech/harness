import { expect, test } from 'bun:test'

import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

import { followHistory } from './history-lineage.ts'
import { projectStopSequence, projectThreadRun, projectThreadStatus } from './thread-status.ts'

const runId = RunId.make('original-run')
const newRun = RunId.make('next-run')
const inputId = InputId.make('accepted-input')
const toolCallId = ToolCallId.make('question')

const event = (
  sequence: number,
  recordedAt: number | null,
  data: ThreadEventData,
): ThreadEvent => ({
  ...data,
  sequence,
  recordedAt,
})

const accepted = event(2, 100, { _tag: 'InputAccepted', runId, inputId })

const interrupted = event(3, 200, {
  _tag: 'InputAccepted',
  runId,
  inputId: InputId.make('interrupt'),
})

const question = {
  runId,
  toolCallId,
  questions: [
    {
      question: 'Which color?',
      field: 'SingleChoice' as const,
      options: [{ label: 'blue' }, { label: 'green' }],
    },
  ],
}

const waiting = event(4, 300, { _tag: 'QuestionAsked', ...question })

const answered = event(5, 400, {
  _tag: 'QuestionAnswered',
  runId,
  toolCallId,
  inputId: InputId.make('answer'),
  text: 'blue',
})

const failure = { reason: 'BillingRestricted', message: 'Recorded failure.' } as const
const paused = event(6, 500, { _tag: 'RunPaused', runId, ...failure })

const parked = event(7, 600, {
  _tag: 'ToolCallStarted',
  runId,
  toolCallId,
  boardWait: { until: 'Ready' },
})

const parkedOnTask = event(7, 600, {
  _tag: 'ToolCallStarted',
  runId,
  toolCallId,
  boardWait: { until: 'Ready', title: 'Check the guide' },
})

const ended = event(7, 600, { _tag: 'RunEnded', runId })
const failed = event(7, 600, { _tag: 'RunEnded', runId, failure })

const queued = event(8, 700, {
  _tag: 'InputQueued',
  attachments: [],
  mentions: [],
  inputId: InputId.make('next-input'),
  text: 'Continue.',
  delivery: 'Interrupt',
})

const next = event(9, 800, {
  _tag: 'InputAccepted',
  runId: newRun,
  inputId: InputId.make('next-input'),
})

const cancelled = event(7, 600, { _tag: 'RunCancelled', runId })

const stoppedAfterEnd = event(9, 800, { _tag: 'RunCancelled', runId, afterEnd: true })

const waitingAlert = { kind: 'Waiting', sequence: 4, count: 1 } as const
const endedAlert = { kind: 'Done', sequence: 7 } as const

const failureAlert = {
  kind: 'Failed',
  sequence: 7,
  reason: 'BillingRestricted',
  paused: false,
} as const

type Case = readonly [
  name: string,
  history: ReadonlyArray<ThreadEvent>,
  readSequence: number,
  live: boolean,
  expected: ReturnType<typeof projectThreadStatus>,
]

const cases: ReadonlyArray<Case> = [
  [
    'a parked question waits without an owner',
    [accepted, waiting],
    0,
    false,
    { status: 'Waiting', alert: waitingAlert, runId, runStartedAt: 100, pendingQuestion: question },
  ],
  [
    'a pending question takes precedence over a live owner',
    [accepted, waiting],
    4,
    true,
    { status: 'Waiting', alert: waitingAlert, runId, runStartedAt: 100, pendingQuestion: question },
  ],
  [
    'an open run with a live owner keeps its first start time',
    [accepted, interrupted],
    4,
    true,
    { status: 'Running', alert: null, runId, runStartedAt: 100 },
  ],
  [
    'an answered question does not hide resumed execution',
    [accepted, waiting, answered, paused],
    5,
    true,
    { status: 'Running', alert: null, runId, runStartedAt: 100 },
  ],
  [
    'a Board wait registered after a provider pause keeps the resumed run open',
    [accepted, paused, parked],
    6,
    false,
    { status: 'Running', alert: null, runId, runStartedAt: 100, boardWait: 'for a ready task' },
  ],
  [
    'a Board wait for one task names it, even while its process is alive',
    [accepted, parkedOnTask],
    6,
    true,
    {
      status: 'Running',
      alert: null,
      runId,
      runStartedAt: 100,
      boardWait: 'to start Check the guide',
    },
  ],
  [
    'a pause after a Board wait takes precedence over the old wait',
    [accepted, { ...parked, sequence: 5 }, paused],
    6,
    false,
    {
      status: 'Failed',
      alert: { ...failureAlert, sequence: 6, paused: true },
      runId,
      runStartedAt: 100,
      failure,
    },
  ],
  [
    'retaining a paused run is not live execution',
    [accepted, paused],
    6,
    false,
    {
      status: 'Failed',
      alert: { ...failureAlert, sequence: 6, paused: true },
      runId,
      runStartedAt: 100,
      failure,
    },
  ],
  [
    'a dead process leaves an open run without a pause event',
    [accepted],
    3,
    false,
    {
      status: 'Failed',
      alert: { kind: 'Failed', sequence: 2, reason: 'RunInterrupted', paused: false },
      runId,
      runStartedAt: 100,
      failure: { reason: 'RunInterrupted', message: 'The run stopped before it finished.' },
    },
  ],
  [
    'a failed end stays failed after it is read',
    [accepted, failed],
    7,
    false,
    { status: 'Failed', alert: failureAlert, runStartedAt: 100, failure },
  ],
  [
    'queued input does not clear a failed end',
    [accepted, failed, queued],
    0,
    true,
    { status: 'Failed', alert: failureAlert, runStartedAt: 100, failure },
  ],
  [
    'later accepted input replaces a failed end',
    [accepted, failed, queued, next],
    7,
    true,
    { status: 'Running', alert: null, runId: newRun, runStartedAt: 800 },
  ],
  [
    'a successful end above the read sequence is done',
    [accepted, ended],
    6,
    false,
    { status: 'Done', alert: endedAlert, runStartedAt: 100 },
  ],
  [
    'a read end is idle',
    [accepted, ended],
    7,
    false,
    { status: 'Idle', alert: endedAlert, runStartedAt: 100 },
  ],
  [
    'queued input alone is idle',
    [queued],
    0,
    false,
    { status: 'Idle', alert: null, runStartedAt: null },
  ],
  [
    'cancellation clears a saved pause without marking the run done',
    [accepted, paused, cancelled],
    6,
    false,
    { status: 'Idle', alert: null, runStartedAt: 100 },
  ],
]

test('the wake dispatcher can admit a wait after a provider pause', () => {
  expect(projectThreadRun([accepted, paused, parked])).toEqual({ runId, lastRunId: runId })
})

test.each([
  ['a successful', ended, { lastRunId: runId, completedSequence: 7 }],
  ['a failed', failed, { lastRunId: runId, failure }],
] as const)(
  'a stop after %s end keeps the result in live and saved history',
  (_, end, expected) => {
    const stop = event(8, 700, { _tag: 'RunCancelled', runId, afterEnd: true })
    const live = [accepted, end, stop]

    followHistory(undefined, live)

    expect(projectThreadRun([accepted, end, stop])).toEqual(expected)
    expect(projectThreadRun(live)).toEqual(expected)
  },
)

test.each(cases)('%s', (_name, history, readSequence, live, expected) => {
  expect(projectThreadStatus(history, readSequence, live)).toEqual(expected)
})

const runActivityUnavailable = {
  reason: 'RunActivityUnavailable',
  message: 'Could not check whether the run is still active.',
} as const

type StopCase = readonly [
  name: string,
  history: ReadonlyArray<ThreadEvent>,
  status: Pick<ThreadDetail, 'status' | 'failure'>,
  expected: Pick<ThreadDetail, 'stopSequence'>,
]

const stopCases: ReadonlyArray<StopCase> = [
  ['a cancelled run can continue', [accepted, cancelled], { status: 'Idle' }, { stopSequence: 7 }],
  [
    'a paused run can continue',
    [accepted, paused],
    { status: 'Failed', failure },
    { stopSequence: 6 },
  ],
  [
    'a failed end can continue',
    [accepted, failed],
    { status: 'Failed', failure },
    { stopSequence: 7 },
  ],
  [
    'a paused run that later ends successfully cannot continue',
    [accepted, paused, ended],
    { status: 'Done' },
    {},
  ],
  [
    'input queued after a stop takes its place',
    [accepted, cancelled, queued],
    { status: 'Idle' },
    {},
  ],
  [
    'a thread that stopped after a successful end can continue from the stop',
    [accepted, ended, stoppedAfterEnd],
    { status: 'Done' },
    { stopSequence: 9 },
  ],
  [
    'a failed end keeps its own place after a stop',
    [accepted, failed, stoppedAfterEnd],
    { status: 'Failed', failure },
    { stopSequence: 7 },
  ],
  [
    'a stop releases the input that was queued before it',
    [accepted, failed, queued, stoppedAfterEnd],
    { status: 'Failed', failure },
    { stopSequence: 9 },
  ],
  [
    'an unconfirmed run activity cannot continue',
    [accepted],
    { status: 'Failed', failure: runActivityUnavailable },
    {},
  ],
]

test.each(stopCases)('%s', (_name, history, status, expected) => {
  expect(projectStopSequence(history, status)).toEqual(expected)
})
