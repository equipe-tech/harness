import { expect, test } from 'bun:test'

import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { roomScenario } from './room-posts.fixture.ts'
import { pendingBoardWait } from './thread-coordination.ts'
import { lifecycleEvent } from './thread-event-filters.ts'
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
  {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  },
]

const result = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'Ready.' },
} as const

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
