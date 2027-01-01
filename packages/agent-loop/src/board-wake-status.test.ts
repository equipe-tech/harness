import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import { Statement } from 'effect/sql'
import type { SqlClient } from 'effect/sql'

import { boardDispatchReceipt } from './board-continuation.ts'
import { recordPlans } from './event-scan.test-utils.ts'
import { roomScenario } from './room-posts.fixture.ts'
import { pendingBoardWait } from './thread-coordination.ts'
import { lifecycleEvent } from './thread-event-filters.ts'
import { sequenced } from './thread-events.test-utils.ts'
import {
  projectStopSequence,
  projectThreadRun,
  projectThreadStatus,
  runIsObserved,
} from './thread-status.ts'
import type { ThreadStore } from './thread-store.ts'
import { workspaceWaitSequences } from './workspace-thread-waits.ts'

const thread = ThreadId.make('a')
const runId = RunId.make('resumed')
const responseId = ResponseId.make('waiting')
const toolCallId = ToolCallId.make('wait')
const condition = { until: 'Ready' } as const

const paused: ThreadEventData = {
  _tag: 'RunPaused',
  runId,
  reason: 'ProviderUnavailable',
  message: 'Reconnect.',
}

const response = {
  _tag: 'ResponseEnded',
  runId,
  responseId,
  decision: 'Continue',
  model: 'stub',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  promptCharacters: 0,
} as const

const parked: ReadonlyArray<ThreadEventData> = [
  { _tag: 'InputAccepted', inputId: InputId.make('go'), runId },
  paused,
  {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', name: 'wait_board', toolCallId, arguments: condition },
  },
  { _tag: 'ToolCallStarted', runId, toolCallId, boardWait: condition },
  response,
]

const result = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'Ready.' },
} as const

test('the paid dispatch covers incomplete tool work but never the response after a boundary', () => {
  const tool = ToolCallId.make('read')
  const next = ResponseId.make('partial')

  const partial = {
    _tag: 'ItemCompleted',
    runId,
    responseId: next,
    item: { _tag: 'ToolCall', name: 'board', toolCallId: tool, arguments: {} },
  } as const

  const prior: ReadonlyArray<ThreadEventData> = [
    ...parked,
    result,
    partial,
    { _tag: 'ToolCallStarted', runId, toolCallId: tool },
    { ...result, toolCallId: tool },
  ]

  const dispatch = (history: ReadonlyArray<ThreadEventData>) =>
    boardDispatchReceipt(sequenced(history), runId)

  expect(dispatch(prior)).toMatchObject({
    checkpoint: { _tag: 'ItemCompleted', sequence: 7 },
    call: { toolCallId: 'wait' },
  })

  const later = {
    ...partial,
    responseId: ResponseId.make('later'),
    item: { _tag: 'AssistantText', text: 'More' },
  } as const

  const inputId = InputId.make('fresh')

  const question = {
    _tag: 'QuestionAsked',
    runId,
    toolCallId: ToolCallId.make('question'),
    questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
  } as const

  expect(dispatch([...prior, { ...response, responseId: next }, later])).toBeUndefined()
  expect(dispatch([...prior, question, later])).toBeUndefined()

  expect(
    dispatch([
      ...prior,
      question,
      { _tag: 'QuestionAnswered', runId, toolCallId: question.toolCallId, inputId, text: 'README' },
      later,
    ]),
  ).toBeUndefined()

  expect(
    dispatch([
      ...prior,
      {
        _tag: 'InputQueued',
        inputId,
        text: 'New task',
        delivery: 'Interrupt',
        attachments: [],
        mentions: [],
      },
      { _tag: 'InputAccepted', runId, inputId },
      later,
    ]),
  ).toBeUndefined()
})

const read = (sql: SqlClient.SqlClient, store: ThreadStore['Service'], view: string) =>
  Effect.gen(function* () {
    const history = yield* store.readForRun(thread)

    if (view === 'full') {
      return history
    }

    const rows = yield* sql<{ sequence: number }>`
      SELECT sequence FROM thread_events t WHERE thread_id = ${thread}
        AND (${lifecycleEvent(sql)} OR sequence IN (
          ${workspaceWaitSequences(sql, sql`t.thread_id`, sql`0`, view === 'indexed')}
        ))
    `

    const kept = new Set(rows.map(({ sequence }) => sequence))

    return history.filter(({ sequence }) => kept.has(sequence))
  })

test('compact status seeks a marked Board start past a pause without scanning ordinary calls', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      yield* store.appendBatch(thread, [
        { _tag: 'InputAccepted', inputId: InputId.make('go'), runId },
        paused,
        { _tag: 'ToolCallStarted', runId, toolCallId },
        result,
      ])

      const { transformer, plans } = recordPlans()

      const waits = sql`SELECT id FROM threads t WHERE t.id=${thread}
        AND EXISTS (${workspaceWaitSequences(sql, sql`t.id`, sql`0`, true)})`

      expect(
        yield* waits.pipe(Effect.provideService(Statement.CurrentTransformer, transformer)),
      ).toEqual([])

      const plan = yield* plans(sql)

      expect(plan).not.toContain(
        'SEARCH thread_events USING PRIMARY KEY (thread_id=? AND sequence>?)',
      )

      expect(plan).toContainEqual(
        expect.stringContaining(
          'USING INDEX thread_events_workspace_board_waits (thread_id=? AND <expr>=? AND sequence>?)',
        ),
      )
    }),
  ))

test('a later top-level start replaces an unfinished marker in compact status', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      yield* store.appendBatch(
        thread,
        parked.filter((event) => event !== paused),
      )

      const events = read(sql, store, 'indexed')

      expect(pendingBoardWait(yield* events)).toMatchObject({ toolCallId })

      yield* store.append(thread, { _tag: 'ToolCallStarted', runId, toolCallId })

      expect(pendingBoardWait(yield* events)).toBeUndefined()
    }),
  ))

const interrupted = (events: ReadonlyArray<ThreadEvent>) => {
  const status = projectThreadStatus(events, 0, false)

  expect(pendingBoardWait(events)).toBeUndefined()
  expect(projectThreadRun(events)).toEqual({ runId, lastRunId: runId })

  expect(status).toMatchObject({
    status: 'Failed',
    runId,
    failure: { reason: 'RunInterrupted' },
    alert: { kind: 'Failed', sequence: 8, reason: 'RunInterrupted', paused: false },
  })

  expect(projectStopSequence(events, status)).toEqual({ stopSequence: 8 })
}

test.each(['full', 'indexed', 'unindexed'])(
  'a committed Board wake stays recoverable after restart until superseded (%s)',
  (view) =>
    roomScenario((sql, store) =>
      Effect.gen(function* () {
        if (view === 'unindexed') {
          yield* sql`DROP INDEX thread_events_workspace_board_waits`
        }

        const events = read(sql, store, view)

        yield* store.appendBatch(thread, [
          ...parked,
          { ...result, nested: { cellId: CellId.make('nested'), line: 1 } },
          { ...result, runId: RunId.make('other') },
        ])

        const waiting = yield* events

        expect(projectThreadStatus(waiting, 0, false).status).toBe('Running')
        expect(runIsObserved(waiting, false)).toBe(false)

        yield* store.append(thread, result)

        interrupted(yield* events)

        yield* store.append(thread, {
          _tag: 'ItemCompleted',
          runId,
          responseId: ResponseId.make('after-wake'),
          item: { _tag: 'AssistantText', text: 'Looking at the Board.' },
        })

        interrupted(yield* events)

        yield* store.append(thread, { ...paused, message: 'New failure.' })

        expect(projectThreadStatus(yield* events, 0, false)).toMatchObject({
          failure: { reason: 'ProviderUnavailable', message: 'New failure.' },
          alert: { sequence: 10, paused: true },
        })
      }),
    ),
)

test('a cancelled Board call is never an acknowledgement of the wait', () =>
  roomScenario((sql, store) =>
    Effect.gen(function* () {
      yield* store.appendBatch(thread, [...parked, { ...result, outcome: { _tag: 'Cancelled' } }])

      for (const view of ['full', 'indexed']) {
        const events = yield* read(sql, store, view)

        expect(pendingBoardWait(events)).toBeUndefined()
        expect(projectThreadStatus(events, 0, false).failure?.reason).toBe('ProviderUnavailable')
      }

      yield* store.append(thread, { _tag: 'RunCancelled', runId })

      expect(projectThreadStatus(yield* read(sql, store, 'indexed'), 0, false).status).toBe('Idle')
    }),
  ))
