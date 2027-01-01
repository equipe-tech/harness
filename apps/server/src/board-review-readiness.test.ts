import { expect, test } from 'bun:test'

import { savedWaits, savedWatches } from '@harness/agent-loop/background-waits'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect } from 'effect'

import { dispatched, opened, reviewer } from './board-dispatch.fixture.ts'
import { create, finishTask, readiness, waitingPeer } from './board-review-readiness.fixture.ts'
import { approvedStart } from './peer-recovery.fixture.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { goal, startBoard } from './team-board.fixture.ts'
import { ended, fails, startedTests, userStops } from './thread-requests.events.fixture.ts'

test('a user cancellation can close part of a plan but every result still needs evidence', () =>
  run(
    Effect.gen(function* () {
      const team = yield* opened
      const { board, plan, asSource, objective, sql, source, inputId, room } = team
      const ready = readiness(team)

      const request = yield* asSource(
        board.mutate(plan('extra'), { objective, revision: 1, action: create }),
      )

      const task = yield* Effect.fromNullishOr(request.task)
      const action = { _tag: 'Cancel', task, reason: 'No longer needed' } as const
      const approval = { threadId: source, inputId, objective, task, revision: 2 }

      yield* asSource(board.mutate(plan('cancel'), { objective, revision: 2, action }, approval))

      expect(yield* ready).toEqual([])

      const completed = yield* finishTask(team, 3)

      expect(yield* ready).toEqual([{ revision: 6, reviewer: source, generation: 1, room }])

      yield* sql`UPDATE board_tasks SET body=json_remove(body,'$.state.evidence') WHERE id=${completed}`

      expect(yield* ready).toEqual([])

      yield* sql`UPDATE board_tasks SET body=json_set(body,'$.state.evidence','Passed','$.state.result',char(9,32))
        WHERE id=${completed}`

      expect(yield* ready).toEqual([])
    }),
  ))

test('a failed start resolves its saved reservation, but progress alone cannot', () =>
  run(
    Effect.gen(function* () {
      const team = yield* approvedStart()
      const { confirm, source, store, request } = team

      yield* confirm()

      const ready = readiness(team)

      yield* finishTask(team)

      expect(yield* ready).toEqual([])

      yield* store.append(source, {
        _tag: 'ThreadRequestProgress',
        request,
        status: 'running',
        targetRun: reviewer,
      })

      expect(yield* ready).toEqual([])

      yield* store.append(source, { _tag: 'ThreadRequestClosed', request, status: 'unavailable' })

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

test('only the withdrawal of the scheduled invitation releases an unaccepted start', () =>
  run(
    Effect.gen(function* () {
      const team = yield* dispatched
      const { store, target, receipt } = team
      const ready = readiness(team)

      yield* finishTask(team)

      yield* store.append(target, receipt)

      expect(yield* ready).toEqual([])

      yield* store.append(target, { _tag: 'InputWithdrawn', inputId: receipt.inputId })

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

test('only an attempt-free parked peer is idle, not its consumed wake or a paused run', () =>
  run(
    Effect.gen(function* () {
      const { board, store, asTarget, target, sql, ready, reopen } = yield* waitingPeer
      const toolCallId = ToolCallId.make('listen')
      const responseId = ResponseId.make('wait')
      const wait = { until: 'Ready' } as const

      expect(yield* ready).toEqual([])

      yield* store.append(target, {
        _tag: 'ItemCompleted',
        runId: reviewer,
        responseId,
        item: { _tag: 'ToolCall', name: 'wait_board', toolCallId, arguments: wait },
      })

      yield* asTarget(
        board.parkBoard({ threadId: target, runId: reviewer, toolCallId }, wait, {
          _tag: 'ResponseEnded',
          runId: reviewer,
          responseId,
          decision: 'Continue',
          model: 'stub',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          promptCharacters: 0,
        }),
      )

      expect(yield* ready).toMatchObject([{ revision: 5 }])

      yield* sql`UPDATE board_waits SET attempt='held' WHERE thread_id=${target}`

      expect(yield* ready).toEqual([])

      yield* sql`UPDATE board_waits SET attempt=NULL WHERE thread_id=${target}`

      yield* sql`UPDATE board_waits SET state='Consumed' WHERE thread_id=${target}`

      yield* store.append(target, {
        _tag: 'ToolCallFinished',
        runId: reviewer,
        toolCallId,
        outcome: { _tag: 'Completed', content: 'Ready' },
      })

      yield* reopen()

      expect(yield* ready).toEqual([])

      yield* store.append(target, {
        _tag: 'RunPaused',
        runId: reviewer,
        reason: 'RateLimited',
        message: 'Wait',
      })

      expect(yield* ready).toEqual([])

      yield* store.append(target, userStops(reviewer))

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

test('revocation and a failed request receipt never prove an accepted run ended', () =>
  run(
    Effect.gen(function* () {
      const { source, receipt, store, target, sql, ready } = yield* waitingPeer

      yield* sql`UPDATE board_runs SET revoked=1 WHERE thread_id=${target}`

      yield* store.append(source, {
        _tag: 'ThreadRequestClosed',
        request: receipt.inputId,
        status: 'failed',
      })

      expect(yield* ready).toEqual([])

      yield* store.append(target, fails(reviewer))

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

test('a queued invitation follow-up outlives its wait row until accepted work ends', () =>
  run(
    Effect.gen(function* () {
      const { store, target, receipt, sql, ready, reopen } = yield* waitingPeer
      const inputId = InputId.make('invitation:report')
      const runId = RunId.make('report')

      const report = {
        ...receipt,
        inputId,
        text: '',
        continuation: true,
        mayNotify: true,
        background: [{ id: 12, status: 'completed' }],
      } as const

      yield* store.appendBatch(target, [startedTests(reviewer, 12), ended(reviewer)])

      expect(yield* ready).toEqual([])

      yield* store.appendBatch(target, [
        { _tag: 'CommandSessionClosed', runId: reviewer, sessionId: 12, reason: 'Exited' },
        report,
      ])

      yield* savedWaits(sql).release(target, [12])

      expect(yield* ready).toEqual([])

      yield* store.append(target, { _tag: 'InputAccepted', inputId, runId })

      yield* reopen()

      expect(yield* ready).toEqual([])

      yield* store.append(target, ended(runId))

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

test('private takeover leaves earlier watches attached but not later commands or watches', () =>
  run(
    Effect.gen(function* () {
      const { store, target, sql, ready } = yield* waitingPeer
      const watches = savedWatches(sql)

      const save = (id: number) =>
        watches.save({
          threadId: target,
          runId: reviewer,
          id,
          name: 'Build',
          watch: {
            target: { kind: 'check', command: 'true', interval: 10 },
            startedAt: 1,
            deadline: 60,
          },
        })

      yield* save(5)

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('private'), reviewer),
        startedTests(reviewer, 7),
      ])

      yield* save(8)

      expect(yield* ready).toEqual([])

      yield* watches.cancel(target, 5)

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

const worker = ThreadId.make('compiler')
const workerRun = RunId.make('build')
const toolCallId = ToolCallId.make('delegate')
const input = InputId.make('task:delegate')

const delegated = {
  _tag: 'TaskDelegated',
  runId: reviewer,
  worker,
  toolCallId,
  task: 'Build',
} as const

const replied = { _tag: 'TaskFinished', runId: reviewer, toolCallId } as const

const finishedCall = Effect.gen(function* () {
  const team = yield* waitingPeer
  const { target, store, ready } = team

  yield* store.appendBatch(target, [delegated, replied, ended(reviewer)])

  expect(yield* ready).toEqual([])

  return team
})

test('a closed worker call needs an exact delivery or withdrawal receipt', () =>
  run(
    Effect.gen(function* () {
      const { target, sql, ready, store } = yield* finishedCall

      yield* sql`INSERT INTO board_worker_withdrawals(thread_id,run_id,worker,input_id)
        VALUES(${target},${reviewer},${worker},${input})`

      expect(yield* ready).toMatchObject([{ revision: 5 }])

      const [queued] = startedInput(input, workerRun)

      yield* store.append(worker, queued)

      expect(yield* ready).toEqual([])

      yield* store.append(worker, { _tag: 'InputWithdrawn', inputId: input })

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

test('worker cancellation still needs the command exit and tool receipt', () =>
  run(
    Effect.gen(function* () {
      const { store, ready } = yield* finishedCall

      yield* store.appendBatch(worker, [
        ...startedInput(input, workerRun),
        { _tag: 'ToolCallStarted', runId: workerRun, toolCallId },
        { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 9 },
        userStops(workerRun),
      ])

      expect(yield* ready).toEqual([])

      yield* store.append(worker, {
        _tag: 'CommandSessionClosed',
        runId: workerRun,
        sessionId: 9,
        reason: 'Exited',
      })

      expect(yield* ready).toEqual([])

      yield* store.append(worker, {
        _tag: 'ToolCallFinished',
        runId: workerRun,
        toolCallId,
        outcome: { _tag: 'Cancelled' },
      })

      expect(yield* ready).toMatchObject([{ revision: 5 }])
    }),
  ))

test('a worker receipt cannot settle two delegations reusing the same input ID', () =>
  run(
    Effect.gen(function* () {
      const { store, target, ready } = yield* waitingPeer

      yield* store.appendBatch(worker, [...startedInput(input, workerRun), ended(workerRun)])

      yield* store.appendBatch(target, [
        delegated,
        replied,
        { ...delegated, task: 'Retry' },
        replied,
        ended(reviewer),
      ])

      expect(yield* ready).toEqual([])
    }),
  ))

test('review seeks duplicate worker calls by coordinator, event kind, worker and call ID', () =>
  run(
    Effect.gen(function* () {
      const { sql, objective } = yield* opened

      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN SELECT revision FROM board_review_ready WHERE objective=${objective}
      `

      const lookup = plan.find(({ detail }) => detail.includes('board_review_worker_call'))

      expect(lookup?.detail).toContain('(thread_id=? AND <expr>=? AND <expr>=? AND <expr>=?)')
    }),
  ))

test('a later private run cannot reuse the same worker call receipt', () =>
  run(
    Effect.gen(function* () {
      const { store, target, ready } = yield* finishedCall
      const runId = RunId.make('private')

      yield* store.appendBatch(worker, [...startedInput(input, workerRun), ended(workerRun)])

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('other'), runId),
        { _tag: 'WorkerMessaged', runId, worker, toolCallId, text: 'Follow up' },
        { ...delegated, runId, worker: ThreadId.make('other-worker') },
      ])

      expect(yield* ready).toMatchObject([{ revision: 5 }])

      yield* store.append(target, { ...delegated, runId })

      expect(yield* ready).toEqual([])
    }),
  ))

test('an interrupted command launch still blocks review after its worker ends', () =>
  run(
    Effect.gen(function* () {
      const { store, ready } = yield* finishedCall
      const cellId = CellId.make('build')
      const call = { runId: workerRun, toolCallId, nested: { cellId, line: 1 } }

      yield* store.appendBatch(worker, [
        ...startedInput(input, workerRun),
        {
          _tag: 'ToolCallStarted',
          ...call,
          nested: { ...call.nested, name: 'exec_command', arguments: { cmd: 'make' } },
        },
        { _tag: 'ToolCallFinished', ...call, outcome: { _tag: 'InterruptedByRestart' } },
        ended(workerRun),
      ])

      expect(yield* ready).toEqual([])
    }),
  ))

test('the reviewer can keep reviewing but not with unconfirmed work of its own', () =>
  run(
    Effect.gen(function* () {
      const team = yield* opened
      const { store, source, plan } = team
      const { runId } = plan('delegate')
      const ready = readiness(team)

      yield* finishTask(team, 1)

      yield* store.append(source, { ...delegated, runId })

      yield* store.appendBatch(worker, [...startedInput(input, workerRun), ended(workerRun)])

      expect(yield* ready).toEqual([])

      yield* store.append(source, { ...replied, runId })

      expect(yield* ready).toMatchObject([{ revision: 4 }])

      yield* store.appendBatch(source, [
        { _tag: 'CommandSessionOpened', runId, sessionId: 18 },
        { _tag: 'CommandSessionClosed', runId, sessionId: 18, reason: 'Lost' },
      ])

      expect(yield* ready).toEqual([])
    }),
  ))

test('a second objective in the same room does not make the first wait for its tasks or starts', () =>
  run(
    Effect.gen(function* () {
      const team = yield* opened
      const { source, target } = team
      const ready = readiness(team)

      yield* finishTask(team, 1)

      const { asSource, board, plan, audience, inputId } = yield* startBoard({
        ...team,
        source: target,
        target: source,
      })

      const direction = { threadId: target, inputId, audience: yield* audience }
      const { objective } = yield* asSource(board.open(plan('another'), goal, direction))

      yield* asSource(board.mutate(plan('plan'), { objective, revision: 1, action: create }))

      yield* asSource(board.invitePeer(plan('invite'), { revision: 2, member: source }, true))

      expect(yield* ready).toMatchObject([{ revision: 4 }])
    }),
  ))
