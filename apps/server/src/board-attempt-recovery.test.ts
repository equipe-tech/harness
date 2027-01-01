import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { AttemptId } from '@harness/contracts/board'
import type { BoardRecover } from '@harness/contracts/board'
import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { QuestionReply } from '@harness/contracts/question'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { post } from './board-consent.fixture.ts'
import { makeWorkerWithdrawals } from './board-worker-withdrawals.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { reservedBoard } from './team-board.fixture.ts'
import { ended, fromPeer, userStops } from './thread-requests.events.fixture.ts'

const approval = { _tag: 'Answered', answers: [{ choices: ['Reopen this task'] }] } as const
const create = { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] } as const
const stale = AttemptId.make('earlier')
const worker = ThreadId.make('compiler')
const workerRun = RunId.make('compile')
const call = ToolCallId.make('build')
const cellId = CellId.make('session')

const suspended = Effect.fnUntraced(function* (
  history: (runId: RunId) => ReadonlyArray<ThreadEventData> = (id) => [userStops(id)],
) {
  const team = yield* reservedBoard
  const { reservation, source, target, plan, review, store, board, asSource, asTarget } = team
  const { objective, revision } = reservation
  const { runId } = review('claim')

  yield* team.accept()

  yield* asSource(board.mutate(plan('create'), { objective, revision, action: create }))

  const claimed = yield* asTarget(
    board.mutate(review('claim'), {
      objective,
      revision: 3,
      action: { _tag: 'Claim' },
    }),
  )

  const task = yield* Effect.fromNullishOr(claimed.task)
  const attempt = yield* Effect.fromNullishOr(claimed.attempt)

  yield* asSource(
    board.mutate(plan('dependent'), {
      objective,
      revision: 4,
      action: { ...create, title: 'Deploy', needs: [task] },
    }),
  )

  yield* store.appendBatch(target, history(runId))

  const command: BoardRecover = { revision: 6, action: { _tag: 'Recover', task, attempt } }
  const read = asSource(board.read(plan('inspect'), objective))
  const propose = plan('propose')
  const proposal = yield* asSource(board.recoverAttempt(propose, command))

  if (proposal._tag !== 'Confirm') {
    return yield* Effect.die('Expected a confirmation question')
  }

  const questions = [proposal.question]

  const asked = yield* store.append(source, {
    _tag: 'QuestionAsked',
    runId: propose.runId,
    toolCallId: propose.toolCallId,
    questions,
    team: proposal.proposal,
  })

  const answer = (reply: QuestionReply = approval) =>
    store.append(source, {
      _tag: 'QuestionAnswered',
      runId: propose.runId,
      toolCallId: propose.toolCallId,
      inputId: InputId.make('answer'),
      teamQuestionSequence: asked.sequence,
      text: replyText(questions, reply),
      reply,
    })

  const recover = (input = command, id = 'recover') =>
    asSource(board.recoverAttempt(plan(id), input))

  const held = Effect.gen(function* () {
    expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Busy' })

    expect(yield* read).toMatchObject({
      revision: 6,
      ready: [],
      tasks: [
        { state: { _tag: 'Suspended', attempt, run: runId, member: target } },
        { state: { _tag: 'Open' }, needs: [task] },
      ],
    })
  })

  return { ...team, answer, command, read, recover, held, objective, attempt, runId, task }
})

test('a cancelled peer needs exact consent, then a new run can reclaim only with a new attempt', () =>
  run(
    Effect.gen(function* () {
      const team = yield* suspended()
      const { answer, recover, read, objective, task, attempt, command, target, source } = team
      const { asSource, asTarget, board, store, plan, review, sql, reopen } = team

      expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Denied' })

      yield* answer()

      const wrong = { ...command, action: { ...command.action, attempt: stale } }

      expect(yield* Effect.flip(recover(wrong))).toMatchObject({ reason: 'NotOwner' })

      expect(yield* Effect.flip(recover({ ...command, revision: 5 }))).toMatchObject({
        reason: 'Changed',
      })

      expect(
        yield* Effect.flip(asSource(board.planning(plan('direct'), command, true))),
      ).toMatchObject({ reason: 'InvalidInput' })

      const result = yield* recover()

      expect(result).toEqual({ _tag: 'Opened', receipt: { objective, revision: 7, task } })
      expect(yield* read).toMatchObject({ revision: 7, ready: [task] })
      expect(yield* Effect.flip(recover(wrong))).toMatchObject({ reason: 'Conflict' })

      expect(yield* Effect.flip(recover(command, 'new-operation'))).toMatchObject({
        reason: 'Changed',
      })

      const again = yield* asSource(
        board.invite(plan('again'), { member: target, objective, revision: 7 }),
      )

      const next = { ...review('again'), runId: RunId.make('again') }

      yield* store.appendBatch(target, fromPeer(again.inputId, next.runId, source))

      const taken = yield* asTarget(
        board.mutate(next, { objective, revision: 8, action: { _tag: 'Claim', task } }),
      )

      const fresh = yield* Effect.fromNullishOr(taken.attempt)

      expect(fresh).not.toBe(attempt)

      const late = { _tag: 'Complete', task, attempt, result: 'Late', evidence: 'Old' } as const
      const change = { objective, revision: 9, action: late }

      expect(yield* Effect.flip(asTarget(board.mutate(review('late'), change)))).toMatchObject({
        reason: 'Denied',
      })

      expect(
        yield* Effect.flip(asTarget(board.mutate({ ...next, toolCallId: call }, change))),
      ).toMatchObject({ reason: 'NotOwner' })

      expect(yield* Effect.flip(asTarget(board.recoverAttempt(next, command)))).toMatchObject({
        reason: 'Denied',
      })

      const restarted = yield* reopen()

      expect(yield* asSource(restarted.recoverAttempt(plan('recover'), command))).toEqual(result)

      expect(yield* read).toMatchObject({
        revision: 9,
        ready: [],
        tasks: [{ state: { _tag: 'Claimed', member: target, attempt: fresh } }, { needs: [task] }],
      })

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[9]])
    }),
  ))

test.each([
  {
    reason: 'declined',
    reply: { _tag: 'Answered', answers: [{ choices: ['Keep it suspended'] }] },
  },
  { reason: 'dismissed', reply: { _tag: 'Dismissed' } },
  {
    reason: 'typed label',
    reply: { _tag: 'Answered', answers: [{ choices: [], text: 'Reopen this task' }] },
  },
] satisfies ReadonlyArray<{ reason: string; reply: QuestionReply }>)(
  'a $reason answer neither releases nor re-prompts for the attempt',
  ({ reply }) =>
    run(
      Effect.gen(function* () {
        const { answer, read, recover } = yield* suspended()

        yield* answer(reply)

        expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Denied' })
        expect(yield* read).toMatchObject({ revision: 6, ready: [] })
      }),
    ),
)

test('a typed refresh only proposes a new question after the Room changes', () =>
  run(
    Effect.gen(function* () {
      const team = yield* suspended()
      const { answer, recover, read } = team

      yield* answer({ _tag: 'Answered', answers: [{ choices: [], text: 'Update this proposal' }] })

      expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Denied' })

      yield* post(team, 'Later')

      expect(yield* recover()).toMatchObject({
        _tag: 'Confirm',
        proposal: { audience: { sequence: 1 }, recovery: { attempt: team.attempt, revision: 6 } },
      })

      expect(yield* read).toMatchObject({ revision: 6, ready: [] })
    }),
  ))

test('a Room post after approval requires a fresh choice rather than consuming stale authority', () =>
  run(
    Effect.gen(function* () {
      const team = yield* suspended()

      yield* team.answer()

      yield* post(team, 'After approval')

      expect(yield* team.recover()).toMatchObject({
        _tag: 'Confirm',
        proposal: { audience: { sequence: 1 }, recovery: { attempt: team.attempt } },
      })

      expect(yield* team.read).toMatchObject({ revision: 6, ready: [] })
    }),
  ))

test('a changed claimant invalidates even a structured approval at the same revision', () =>
  run(
    Effect.gen(function* () {
      const { sql, answer, recover, read } = yield* suspended()

      yield* answer()

      yield* sql`UPDATE board_tasks SET body = json_set(body, '$.state.run', 'other') WHERE owner IS NOT NULL`

      expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Changed' })
      expect(yield* read).toMatchObject({ revision: 6, ready: [] })
    }),
  ))

test('the writer checks live ownership, waits and command receipts on the prior run after approval', () =>
  run(
    Effect.gen(function* () {
      const { answer, sql, runId, store, target, held, recover, asTarget } = yield* suspended(
        (id) => [{ _tag: 'CommandSessionOpened', runId: id, sessionId: 20 }, ended(id)],
      )

      const watches = savedWatches(sql)

      yield* answer()

      yield* held

      yield* watches.save({
        threadId: target,
        runId,
        id: 901,
        name: 'Check build',
        watch: {
          target: { kind: 'check', command: 'true', interval: 60 },
          startedAt: 1,
          deadline: 4_000_000_000_000,
        },
      })

      yield* store.append(target, {
        _tag: 'CommandSessionClosed',
        runId,
        sessionId: 20,
        reason: 'Exited',
      })

      yield* held

      yield* watches.cancel(target, 901)

      yield* asTarget(held)

      expect(yield* recover()).toMatchObject({ receipt: { revision: 7 } })
    }),
  ))

const unsettled = [
  {
    name: 'missing tool receipt',
    events: (runId) => [{ _tag: 'ToolCallStarted', runId, toolCallId: call }, ended(runId)],
  },
  {
    name: 'pause without a terminal event',
    events: (runId) => [{ _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' }],
  },
  {
    name: 'lost session from a previous run',
    events: (runId) => [
      {
        _tag: 'CommandSessionClosed',
        runId: RunId.make('previous'),
        sessionId: 12,
        reason: 'Lost',
      },
      ended(runId),
    ],
  },
  {
    name: 'interrupted command',
    events: (runId) => [
      {
        _tag: 'ToolCallStarted',
        runId,
        toolCallId: call,
        nested: { cellId, line: 1, name: 'exec_command', arguments: { cmd: 'make' } },
      },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: call,
        nested: { cellId, line: 1 },
        outcome: { _tag: 'InterruptedByRestart' },
      },
      ended(runId),
    ],
  },
  {
    name: 'live cell',
    events: (runId) => [{ _tag: 'CellStarted', runId, toolCallId: call, cellId }, userStops(runId)],
  },
  {
    name: 'uncollected cell',
    events: (runId) => [
      { _tag: 'CellStarted', runId, toolCallId: call, cellId },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: call,
        cellDelivery: { cellId, status: 'Yielded' },
        outcome: { _tag: 'Completed', content: 'Yielded' },
      },
      { _tag: 'CellEnded', runId, cellId, status: 'Completed' },
      ended(runId),
    ],
  },
  {
    name: 'cancelled launch with no session receipt',
    events: (runId) => [
      {
        _tag: 'ToolCallStarted',
        runId,
        toolCallId: call,
        nested: { cellId, line: 1, name: 'exec_command', arguments: { cmd: 'make' } },
      },
      {
        _tag: 'ToolCallFinished',
        runId,
        toolCallId: call,
        nested: { cellId, line: 1 },
        outcome: { _tag: 'Cancelled' },
      },
      userStops(runId),
    ],
  },
  {
    name: 'open task',
    events: (runId) => [
      { _tag: 'TaskDelegated', worker, runId, toolCallId: call, task: 'Build' },
      ended(runId),
    ],
  },
] satisfies ReadonlyArray<{
  name: string
  events: (runId: RunId) => ReadonlyArray<ThreadEventData>
}>

test.each(unsettled)('approved recovery holds the attempt with $name', ({ events }) =>
  run(
    Effect.gen(function* () {
      const { answer, held } = yield* suspended(events)

      yield* answer()

      yield* held
    }),
  ),
)

test('an interrupted file read is not an unconfirmed command launch', () =>
  run(
    Effect.gen(function* () {
      const { answer, recover } = yield* suspended((runId) => [
        {
          _tag: 'ToolCallStarted',
          runId,
          toolCallId: call,
          nested: { cellId, line: 1, name: 'read', arguments: { path: 'README.md' } },
        },
        {
          _tag: 'ToolCallFinished',
          runId,
          toolCallId: call,
          nested: { cellId, line: 1 },
          outcome: { _tag: 'InterruptedByRestart' },
        },
        ended(runId),
      ])

      yield* answer()

      expect(yield* recover()).toMatchObject({ receipt: { revision: 7 } })
    }),
  ))

const cancelledWorker = (runId: RunId): ReadonlyArray<ThreadEventData> => [
  { _tag: 'TaskDelegated', worker, runId, toolCallId: call, task: 'Build' },
  { _tag: 'TaskFinished', runId, toolCallId: call },
  { _tag: 'ToolCallFinished', runId, toolCallId: call, outcome: { _tag: 'Cancelled' } },
  userStops(runId),
]

test('a cancelled coordinator needs confirmed non-delivery when a worker receipt is missing', () =>
  run(
    Effect.gen(function* () {
      const { answer, database, target, store, held, recover } = yield* suspended(cancelledWorker)

      yield* answer()

      yield* held

      const record = makeWorkerWithdrawals(database, {}, { settingUp: () => false }, store.read)

      yield* record(target, yield* store.read(target))

      expect(yield* recover()).toMatchObject({ receipt: { revision: 7 } })
    }),
  ))

test('a late worker command keeps the old attempt until the actual worker exits', () =>
  run(
    Effect.gen(function* () {
      const { answer, store, held, recover } = yield* suspended(cancelledWorker)

      yield* answer()

      yield* store.appendBatch(worker, [
        ...startedInput(InputId.make('task:build'), workerRun),
        { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 11 },
      ])

      yield* held

      yield* store.append(worker, userStops(workerRun))

      yield* held

      yield* store.append(worker, {
        _tag: 'CommandSessionClosed',
        runId: workerRun,
        sessionId: 11,
        reason: 'Exited',
      })

      expect(yield* recover()).toMatchObject({ receipt: { revision: 7 } })
    }),
  ))
