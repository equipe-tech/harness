import { expect, test } from 'bun:test'

import { planningOrigin } from '@harness/agent-loop/run-authority'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { ThreadCatalog, threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'

import { reviewer } from './board-dispatch.fixture.ts'
import { boundary } from './board-review-readiness.fixture.ts'
import { continuation, inputId, readyPeer } from './board-wake-dispatch.fixture.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { ended } from './thread-requests.events.fixture.ts'

const peer = Effect.gen(function* () {
  const team = yield* readyPeer
  const { board, asSource, plan, objective, charge, sql } = team

  expect(yield* charge).toBe(true)

  const claim = yield* asSource(
    board.mutate(plan('claim'), { objective, revision: 3, action: { _tag: 'Claim' } }),
  )

  const task = yield* Effect.fromNullishOr(claim.task)
  const attempt = yield* Effect.fromNullishOr(claim.attempt)

  const complete = asSource(
    board.mutate(plan('complete'), {
      objective,
      revision: 4,
      action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Build passed' },
    }),
  )

  const ready = sql`SELECT revision FROM board_review_ready WHERE objective=${objective}`.values

  return { ...team, task, complete, ready }
})

type Peer = Effect.Success<typeof peer>

const seal = Effect.fnUntraced(function* (team: Peer, revision: number) {
  const { store, source, plan, asSource, board, sql } = team
  const call = plan('review')
  const { runId, toolCallId } = call
  const end = boundary(runId, 'End')
  const decision = { revision, generation: 1, assessment: 'Build verified', report: 'Built.' }

  yield* store.append(source, {
    _tag: 'ItemCompleted',
    runId,
    responseId: end.responseId,
    item: { _tag: 'ToolCall', name: 'review_board', toolCallId, arguments: decision },
  })

  const result = yield* Effect.result(asSource(board.review(call, decision, end)))
  const reports = yield* sql`SELECT revision FROM board_reports`.values

  if (result._tag === 'Failure') {
    expect(result.failure).toMatchObject({ reason: 'NotReady' })
  } else {
    expect(reports).toEqual([[revision]])
  }

  return reports
})

const runId = reviewer
const accepted = { _tag: 'InputAccepted', runId, inputId } as const
const start = { _tag: 'CommandSessionOpened', runId, sessionId: 14 } as const
const close = { _tag: 'CommandSessionClosed', runId, sessionId: 14, reason: 'Exited' } as const

test('Continue keeps the paid run and its subsequent command in scope through restart', () =>
  run(
    Effect.gen(function* () {
      const team = yield* peer
      const { store, target, complete, ready, reopen } = team

      yield* complete

      yield* store.appendBatch(target, [continuation, accepted])

      expect(planningOrigin(yield* store.read(target), target, runId)?.kind).toBe('Invitation')
      expect(yield* ready).toEqual([])

      yield* store.appendBatch(target, [start, ended(runId)])

      yield* reopen()

      expect(yield* seal(team, 5)).toEqual([])

      yield* store.append(target, close)

      expect(yield* ready).toEqual([[5]])
    }),
  ))

const failedAcceptance = (
  id: string,
  reason: 'ThreadStoreFailed' | 'ProviderUnavailable' | 'InvalidRequest',
): ReadonlyArray<ThreadEventData> => {
  const inputId = InputId.make(id)

  return [
    { ...continuation, inputId },
    { _tag: 'InputWithdrawn', inputId },
    {
      _tag: 'RunPaused',
      runId,
      reason,
      failedBoardNote: inputId,
      message: 'Could not accept input',
    },
  ]
}

test('a fresh Continue after failed acceptances still owns work under the original debit', () =>
  run(
    Effect.gen(function* () {
      const team = yield* peer
      const { store, target, complete, ready, sql } = team

      yield* complete

      yield* store.appendBatch(target, [
        ...failedAcceptance('first', 'ThreadStoreFailed'),
        ...failedAcceptance('second', 'InvalidRequest'),
        ...failedAcceptance('third', 'ProviderUnavailable'),
        continuation,
        accepted,
      ])

      expect(planningOrigin(yield* store.read(target), target, runId)?.kind).toBe('Invitation')

      expect(yield* sql`SELECT count(*) FROM room_wakes WHERE thread_id=${target}`.values).toEqual([
        [1],
      ])

      yield* store.appendBatch(target, [start, ended(runId)])

      expect(yield* seal(team, 5)).toEqual([])

      yield* store.append(target, close)

      expect(yield* ready).toEqual([[5]])
    }),
  ))

test('retiring the dispatch during a response retry cannot erase work after Continue', () =>
  run(
    Effect.gen(function* () {
      const team = yield* peer
      const { store, target, complete, sql, allow, ready, reopen, policy, project } = team
      const responseId = ResponseId.make('retry')

      yield* complete

      yield* store.appendBatch(target, [
        continuation,
        accepted,
        start,
        {
          _tag: 'ItemCompleted',
          runId,
          responseId,
          item: { _tag: 'AssistantText', text: 'Partial' },
        },
        {
          _tag: 'ResponseRetryScheduled',
          runId,
          responseId,
          reason: 'TransportFailed',
          attempt: 1,
          retryAt: 0,
        },
      ])

      expect(yield* ready).toEqual([])

      yield* allow(false)

      yield* allow(true)

      expect(yield* sql`SELECT state FROM board_waits WHERE thread_id=${target}`.values).toEqual([
        ['Cancelled'],
      ])

      expect(yield* ready).toEqual([])

      yield* store.appendBatch(target, [{ ...close, reason: 'Lost' }, ended(runId)])

      yield* policy.group({ action: 'remove', project, threads: [target] })

      yield* reopen()

      expect(yield* seal(team, 6)).toEqual([])
    }),
  ))

test.each(['Interrupt', 'FollowUp'] as const)(
  'an unmarked %s withdrawal and pause cannot admit a later Board Continue',
  (delivery) =>
    run(
      Effect.gen(function* () {
        const { store, target, complete, ready } = yield* peer
        const other = InputId.make('not-an-interrupt')

        yield* complete

        yield* store.appendBatch(target, [
          { ...continuation, inputId: other, delivery },
          { _tag: 'InputWithdrawn', inputId: other },
          { _tag: 'RunPaused', runId, reason: 'ThreadStoreFailed', message: 'Storage failure' },
          continuation,
          accepted,
          start,
        ])

        expect(planningOrigin(yield* store.read(target), target, runId)).toBeUndefined()
        expect(yield* ready).toEqual([[5]])
      }),
    ),
)

test.each([
  { reason: 'private message', queued: startedInput(inputId, runId)[0] },
  { reason: 'follow-up', queued: { ...continuation, delivery: 'FollowUp' } as const },
  { reason: 'new account', queued: { ...continuation, account: 'private' } },
])('a $reason does not inherit the scope of the paid peer wake', ({ queued }) =>
  run(
    Effect.gen(function* () {
      const team = yield* peer
      const { store, target, complete } = team

      yield* complete

      yield* store.appendBatch(target, [queued, accepted, start])

      expect(planningOrigin(yield* store.read(target), target, runId)).toBeUndefined()
      expect(yield* seal(team, 5)).toEqual([[5]])
    }),
  ),
)

test('a second pending input prevents an empty interruption from extending the Board run', () =>
  run(
    Effect.gen(function* () {
      const { store, target, complete, ready } = yield* peer
      const [other] = startedInput(InputId.make('other'), runId)

      yield* complete

      yield* store.appendBatch(target, [other, continuation, accepted, start])

      expect(planningOrigin(yield* store.read(target), target, runId)).toBeUndefined()
      expect(yield* ready).toEqual([[5]])
    }),
  ))

test('review must wait for actionable Help even before the parked peer consumes its signal', () =>
  run(
    Effect.gen(function* () {
      const { source, plan, asSource, target, store, board, asTarget, task, complete, ready, sql } =
        yield* peer

      const toolCallId = ToolCallId.make('help')
      const wait = { until: 'Help', task } as const
      const end = boundary(runId, 'Continue')
      const call = { threadId: target, runId, toolCallId }

      yield* store.append(target, {
        _tag: 'ItemCompleted',
        runId,
        responseId: end.responseId,
        item: { _tag: 'ToolCall', name: 'wait_board', toolCallId, arguments: wait },
      })

      yield* asTarget(board.parkBoard(call, wait, end))

      yield* complete

      const listener = plan('reviewer')
      const condition = { until: 'Review' } as const
      const parked = boundary(listener.runId, 'Continue')

      yield* store.append(source, {
        _tag: 'ItemCompleted',
        runId: listener.runId,
        responseId: parked.responseId,
        item: {
          _tag: 'ToolCall',
          name: 'wait_board',
          toolCallId: listener.toolCallId,
          arguments: condition,
        },
      })

      yield* asSource(board.parkBoard(listener, condition, parked))

      const listen = asSource(board.resumeBoard(listener))

      expect(yield* listen).toBe(false)
      expect(yield* sql`SELECT until FROM board_pending_signals`.values).toEqual([['Help']])
      expect(yield* ready).toEqual([])
      expect(yield* asTarget(board.resumeBoard(call))).toBe(true)
      expect(yield* ready).toEqual([])

      yield* store.append(target, ended(runId))

      expect(yield* ready).toEqual([[5]])
      expect(yield* listen).toBe(true)

      expect(yield* sql`SELECT revision,state,actor FROM board_reviews`.values).toEqual([
        [5, 'Consumed', target],
      ])

      expect(yield* sql`SELECT author FROM room_wakes WHERE thread_id=${source}`.values).toEqual([
        [target],
      ])
    }),
  ))

const deletion = Effect.gen(function* () {
  const team = yield* peer
  const { database, target, complete } = team
  const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
  const { deletions } = catalog

  yield* complete

  const remove = Effect.scoped(
    Effect.gen(function* () {
      yield* deletions.reserveDeparture(target)

      yield* deletions.remove(target, yield* deletions.snapshot(target), null)
    }),
  )

  return { ...team, catalog, remove }
})

const toolCallId = ToolCallId.make('launch')
const nested = { cellId: CellId.make('script'), line: 1 }

const interrupted: ReadonlyArray<ThreadEventData> = [
  {
    _tag: 'ToolCallStarted',
    runId,
    toolCallId,
    nested: { ...nested, name: 'exec_command', arguments: { cmd: 'make' } },
  },
  {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    nested,
    outcome: { _tag: 'InterruptedByRestart' },
  },
]

test.each([
  { outcome: 'lost command', events: [start, { ...close, reason: 'Lost' } as const] },
  { outcome: 'interrupted launch', events: interrupted },
  { outcome: 'missing command exit', events: [start] },
])('peer deletion cannot replace settlement evidence: $outcome', ({ events }) =>
  run(
    Effect.gen(function* () {
      const team = yield* deletion
      const { store, target, ready, remove, reopen } = team

      yield* store.appendBatch(target, [...events, ended(runId)])

      expect(yield* ready).toEqual([])

      yield* remove

      yield* reopen()

      expect(yield* store.read(target)).toEqual([])
      expect(yield* seal(team, 6)).toEqual([])
    }),
  ),
)

test('a recorded exit permits review after deletion, missing evidence alone does not', () =>
  run(
    Effect.gen(function* () {
      const { store, target, ready, remove, sql } = yield* deletion

      yield* store.appendBatch(target, [start, close, ended(runId)])

      yield* remove

      expect(yield* ready).toEqual([[6]])

      yield* sql`DELETE FROM board_review_departures WHERE thread_id=${target}`

      expect(yield* ready).toEqual([])
    }),
  ))

test('deleting a queued invitation report is not evidence of withdrawal', () =>
  run(
    Effect.gen(function* () {
      const { store, target, receipt, ready, remove } = yield* deletion

      yield* store.appendBatch(target, [
        start,
        close,
        ended(runId),
        {
          ...receipt,
          inputId: InputId.make('invitation:report'),
          text: '',
          continuation: true,
          mayNotify: true,
          background: [{ id: 14, status: 'completed' }],
        },
      ])

      expect(yield* ready).toEqual([])

      yield* remove

      expect(yield* ready).toEqual([])
    }),
  ))

test.each([
  { reason: 'Exited', reports: [[6]] },
  { reason: 'Lost', reports: [] },
] as const)(
  'deleting both threads preserves the worker command disposition: $reason',
  ({ reason, reports }) =>
    run(
      Effect.gen(function* () {
        const team = yield* deletion
        const { store, target, catalog, remove } = team
        const worker = ThreadId.make('!first')
        const build = RunId.make('build')

        yield* catalog.prepareWorker(worker, target)

        yield* store.appendBatch(target, [
          { _tag: 'TaskDelegated', runId, worker, toolCallId, task: 'Build' },
          { _tag: 'TaskFinished', runId, toolCallId },
          ended(runId),
        ])

        yield* store.appendBatch(worker, [
          ...startedInput(InputId.make('task:launch'), build),
          { ...start, runId: build },
          { ...close, runId: build, reason },
          ended(build),
        ])

        yield* remove

        expect(yield* store.read(worker)).toEqual([])
        expect(yield* seal(team, 6)).toEqual(reports)
      }),
    ),
)

const build = CellId.make('build')

const delivery = (cellId: CellId, status: 'Yielded' | 'Collected') => ({
  _tag: 'ToolCallFinished' as const,
  runId,
  toolCallId: status === 'Yielded' ? toolCallId : ToolCallId.make('collect'),
  cellDelivery: { cellId, status },
  outcome: { _tag: 'Completed' as const, content: 'Done' },
})

test.each([
  { receipt: 'Yielded', extra: [], reports: [] },
  { receipt: 'another cell', extra: [delivery(CellId.make('other'), 'Collected')], reports: [] },
  { receipt: 'Collected', extra: [delivery(build, 'Collected')], reports: [[5]] },
] as const)('a peer cell must deliver its output before sealing: $receipt', ({ extra, reports }) =>
  run(
    Effect.gen(function* () {
      const team = yield* peer
      const { target, store, complete } = team

      yield* complete

      yield* store.appendBatch(target, [
        { _tag: 'CellStarted', runId, toolCallId, cellId: build },
        { _tag: 'CellEnded', runId, cellId: build, status: 'Completed' },
        delivery(build, 'Yielded'),
        ...extra,
        ended(runId),
      ])

      expect(yield* seal(team, 5)).toEqual(reports)
    }),
  ),
)
