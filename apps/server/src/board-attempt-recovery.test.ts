import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { AttemptId } from '@harness/contracts/board'
import type { BoardStop } from '@harness/contracts/board-view'
import { CellId, InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { QuestionReply } from '@harness/contracts/question'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

import { post } from './board-consent.fixture.ts'
import { suspendedWork } from './board-signals.fixture.ts'
import { pendingBoardSignals } from './board-signals.ts'
import { stoppedTasks } from './board-stopped-tasks.ts'
import { makeWorkerWithdrawals } from './board-worker-withdrawals.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { changesAccount, ended, fails, userStops } from './thread-requests.events.fixture.ts'

const stale = AttemptId.make('earlier')
const worker = ThreadId.make('compiler')
const workerRun = RunId.make('compile')
const call = ToolCallId.make('build')
const cellId = CellId.make('session')
const nested = { cellId, line: 1 }

const proposes = (uncertain: ReadonlyArray<string>) => ({
  _tag: 'Confirm',
  proposal: { _tag: 'Recover', uncertain },
})

test('recovery offers Ready once after approval, not on proposal or receipt replay', () =>
  run(
    Effect.gen(function* () {
      const { register, admit, sql, source, task, recover, answer } = yield* suspendedWork()
      const wait = yield* register(7, { until: 'Ready' })

      expect(yield* recover()).toMatchObject(proposes([]))
      expect(yield* pendingBoardSignals(sql)).toEqual([])

      yield* answer()

      const receipt = yield* recover()

      expect(yield* pendingBoardSignals(sql)).toEqual([wait])

      expect(yield* admit(wait.operation)).toEqual({
        until: 'Ready',
        task,
        cause: 'Ready',
        revision: 7,
      })

      expect(yield* recover()).toEqual(receipt)
      expect(yield* sql`SELECT author, sequence FROM room_wakes`.values).toEqual([[source, 7]])
    }),
  ))

test('a cancelled peer needs exact consent, then a new run can reclaim only with a new attempt', () =>
  run(
    Effect.gen(function* () {
      const team = yield* suspendedWork()
      const { answer, recover, read, objective, task, attempt, command, target, source } = team
      const { asSource, asTarget, board, store, plan, review, sql, reopen } = team

      expect(yield* recover()).toMatchObject({
        _tag: 'Confirm',
        proposal: {
          _tag: 'Recover',
          task,
          attempt,
          member: target,
          title: 'Build',
          expected: 'Artifact',
          uncertain: [],
        },
      })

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

      const invite = asSource(
        board.invitePeer(plan('again'), { member: target, revision: 7 }, true),
      )

      expect(yield* Effect.flip(invite)).toMatchObject({ reason: 'Stopped' })

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('dm'), RunId.make('dm')),
        ended(RunId.make('dm')),
      ])

      const { receipt: again } = yield* invite

      const next = { ...review('again'), runId: RunId.make('again') }

      yield* store.appendBatch(target, [
        {
          _tag: 'InputQueued',
          inputId: again.inputId,
          text: 'Join again.',
          delivery: 'FollowUp',
          mentions: [],
          attachments: [],
          origin: {
            kind: 'Request',
            request: again.inputId,
            thread: source,
            invitation: objective,
          },
        },
        { _tag: 'InputAccepted', inputId: again.inputId, runId: next.runId },
      ])

      const taken = yield* asTarget(
        board.mutate(next, { revision: 8, action: { _tag: 'Claim', task } }),
      )

      const fresh = yield* Effect.fromNullishOr(taken.attempt)

      expect(fresh).not.toBe(attempt)

      const late = { _tag: 'Complete', task, attempt, result: 'Late', evidence: 'Old' } as const
      const change = { revision: 9, action: late }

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

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[8]])
    }),
  ))

test.each([
  {
    reason: 'declined',
    reply: { _tag: 'Answered', answers: [{ choices: ['Keep its owner'] }] },
  },
  { reason: 'dismissed', reply: { _tag: 'Dismissed' } },
] satisfies ReadonlyArray<{ reason: string; reply: QuestionReply }>)(
  'a $reason answer neither releases nor re-prompts for the attempt',
  ({ reply }) =>
    run(
      Effect.gen(function* () {
        const { answer, read, recover } = yield* suspendedWork()

        yield* answer(reply)

        expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Denied' })
        expect(yield* read).toMatchObject({ revision: 6, ready: [] })
      }),
    ),
)

test('a typed approval label opens nothing and asks again', () =>
  run(
    Effect.gen(function* () {
      const { answer, read, recover } = yield* suspendedWork()

      yield* answer({ _tag: 'Answered', answers: [{ choices: [], text: 'Reopen this task' }] })

      expect(yield* recover()).toMatchObject(proposes([]))
      expect(yield* read).toMatchObject({ revision: 6, ready: [] })
    }),
  ))

test('an approval still opens the task after the Room and the rest of the Board move on', () =>
  run(
    Effect.gen(function* () {
      const team = yield* suspendedWork()
      const { answer, asSource, command, create, read, recover, task } = team

      yield* answer()

      yield* post(team, 'After approval')

      const added = yield* asSource(create(6))

      expect(yield* recover({ ...command, revision: 7 })).toMatchObject({
        receipt: { revision: 8, task },
      })

      expect(yield* read).toMatchObject({ revision: 8, ready: [task, added] })
    }),
  ))

test('an approval does not take the task from an owner that came back and claimed it', () =>
  run(
    Effect.gen(function* () {
      const team = yield* suspendedWork()
      const { answer, asTarget, board, command, read, recover, review, store, target, task } = team
      const back = { ...review('resume'), runId: RunId.make('direct') }

      yield* answer()

      yield* store.appendBatch(target, startedInput(InputId.make('direct'), back.runId))

      const { attempt } = yield* asTarget(
        board.mutate(back, { revision: 6, action: { _tag: 'Claim', task } }),
      )

      yield* store.append(target, ended(back.runId))

      expect(yield* Effect.flip(recover({ ...command, revision: 7 }))).toMatchObject({
        reason: 'NotOwner',
      })

      expect(yield* read).toMatchObject({
        revision: 7,
        stopped: [task],
        tasks: [{ state: { _tag: 'Claimed', member: target, attempt } }, {}],
      })
    }),
  ))

test('recovery refuses an owner with an open command, a saved wait or a live run', () =>
  run(
    Effect.gen(function* () {
      const team = yield* suspendedWork((id) => [
        { _tag: 'CommandSessionOpened', runId: id, sessionId: 20 },
        ended(id),
      ])

      const { answer, sql, runId, store, target, read, recover, asTarget } = team
      const watches = savedWatches(sql)

      const watching = RunId.make('watching')

      const save = watches.save({
        threadId: target,
        runId: watching,
        id: 901,
        name: 'Check build',
        watch: {
          target: { kind: 'check', command: 'true', interval: 60 },
          startedAt: 1,
          deadline: 4_000_000_000_000,
        },
      })

      const held = Effect.gen(function* () {
        const failure = yield* Effect.flip(recover())

        expect(yield* read).toMatchObject({
          revision: 5,
          ready: [],
          tasks: [{ state: { _tag: 'Claimed', attempt: team.attempt } }, {}],
        })

        return failure
      })

      expect(yield* held).toMatchObject({ reason: 'Busy', work: ['command 20'] })

      yield* store.append(target, {
        _tag: 'CommandSessionClosed',
        runId,
        sessionId: 20,
        reason: 'Exited',
      })

      yield* answer()

      yield* store.appendBatch(target, startedInput(InputId.make('watching'), watching))

      yield* save

      yield* store.append(target, ended(watching))

      expect(yield* held).toMatchObject({ reason: 'Busy' })

      yield* watches.cancel(target, 901)

      expect(yield* asTarget(held)).toMatchObject({ reason: 'Busy' })

      expect(yield* recover()).toMatchObject({ receipt: { revision: 6 } })
    }),
  ))

const causes: ReadonlyArray<readonly [string, BoardStop, (runId: RunId) => ThreadEventData]> = [
  ['a stop of the user', 'ByUser', userStops],
  [
    'a stop by another agent',
    'Unexpected',
    (runId) => ({ _tag: 'RunCancelled', runId, source: ThreadId.make('peer') }),
  ],
  [
    'a wait that lost access',
    'Unexpected',
    (runId) => ({ _tag: 'RunCancelled', runId, cause: 'BoardWait' }),
  ],
  ['a billing stop', 'Unexpected', (runId) => fails(runId, 'BillingRestricted')],
  [
    'a pause',
    'Unexpected',
    (runId) => ({ _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' }),
  ],
  ['the end of its run', 'Unexpected', ended],
]

test.each(causes)('%s marks the task as stopped: %s', (_, stop, end) =>
  run(
    Effect.gen(function* () {
      const { sql, task, reservation } = yield* suspendedWork((runId) => [end(runId)])

      expect(yield* stoppedTasks(sql, [reservation.objective])).toEqual(new Map([[task, stop]]))

      yield* sql`DELETE FROM threads WHERE id=(SELECT owner FROM board_tasks WHERE id=${task})`

      expect(yield* stoppedTasks(sql, [reservation.objective])).toEqual(
        new Map([[task, 'Unexpected']]),
      )
    }),
  ),
)

test('an owner whose resumed run only read its notices is not stopped', () =>
  run(
    Effect.gen(function* () {
      const { store, target, runId, task, read } = yield* suspendedWork((id) => [
        { _tag: 'RunPaused', runId: id, reason: 'UsageLimitReached', message: 'Paused' },
      ])

      expect(yield* read).toMatchObject({ stopped: [task] })

      yield* store.append(target, { _tag: 'ProviderAccountBound', runId, account: 'work' })

      expect(yield* read).toMatchObject({ stopped: [] })
    }),
  ))

test('an event that the provider saves just after the stop does not hide the stopped owner', () =>
  run(
    Effect.gen(function* () {
      const { task, read } = yield* suspendedWork((runId) => [
        userStops(runId),
        { _tag: 'ProviderAccountBound', runId, account: 'work' },
      ])

      expect(yield* read).toMatchObject({ stopped: [task] })
    }),
  ))

test('recovery leaves the task with a paused owner that Harness resumes at a scheduled time', () =>
  run(
    Effect.gen(function* () {
      const { sql, target, read, recover } = yield* suspendedWork((runId) => [
        { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' },
      ])

      yield* sql`
        INSERT INTO thread_quota_resumes (thread_id, job)
        SELECT thread_id, json_object('stopSequence', MAX(sequence)) FROM thread_events
        WHERE thread_id=${target}
      `

      expect(yield* read).toMatchObject({ stopped: [] })
      expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Busy' })

      yield* sql`DELETE FROM thread_quota_resumes`

      expect(yield* recover()).toMatchObject(proposes([]))
    }),
  ))

const message = {
  _tag: 'InputQueued',
  inputId: InputId.make('next'),
  text: 'Change plans.',
  delivery: 'FollowUp',
  attachments: [],
  mentions: [],
} as const

test.each([
  { stop: 'a billing stop', end: (id: RunId) => [fails(id, 'BillingRestricted')] },
  { stop: 'an account change', end: changesAccount },
  { stop: 'a stop of the user', end: (id: RunId) => [userStops(id)] },
  {
    stop: 'a pause',
    end: (runId: RunId): ReadonlyArray<ThreadEventData> => [
      { _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' },
    ],
  },
])('a message that $stop left queued does not hide the stopped owner', ({ end }) =>
  run(
    Effect.gen(function* () {
      const { task, read, recover } = yield* suspendedWork((id) => [message, ...end(id)])

      expect(yield* read).toMatchObject({ stopped: [task] })
      expect(yield* recover()).toMatchObject(proposes([]))
    }),
  ),
)

test.each([
  { start: 'the run ends', history: (id: RunId) => [message, ended(id)] },
  { start: 'the run reaches its output limit', history: (id: RunId) => [message, fails(id)] },
  {
    start: 'it arrives after a billing stop',
    history: (id: RunId) => [fails(id, 'BillingRestricted'), message],
  },
])('a message that Harness starts once $start keeps the task with its owner', ({ history }) =>
  run(
    Effect.gen(function* () {
      const { read, recover } = yield* suspendedWork(history)

      expect(yield* read).toMatchObject({ stopped: [] })
      expect(yield* Effect.flip(recover())).toMatchObject({ reason: 'Busy' })
    }),
  ),
)

const launch = (runId: RunId, name = 'exec_command') =>
  ({
    _tag: 'ToolCallStarted',
    runId,
    toolCallId: call,
    nested: { ...nested, name, arguments: {} },
  }) as const

const finish = (runId: RunId, outcome: 'InterruptedByRestart' | 'Cancelled') =>
  ({
    _tag: 'ToolCallFinished',
    runId,
    toolCallId: call,
    nested,
    outcome: { _tag: outcome },
  }) as const

const unread = 'tool calls that never reported a result'

const stops = [
  {
    name: 'a pause without a terminal event',
    events: (runId) => [{ _tag: 'RunPaused', runId, reason: 'RateLimited', message: 'Paused' }],
    uncertain: [],
  },
  {
    name: 'a lost session from before the claim',
    events: (runId) => [
      {
        _tag: 'CommandSessionClosed',
        runId: RunId.make('previous'),
        sessionId: 12,
        reason: 'Lost',
      },
      ended(runId),
    ],
    uncertain: [],
  },
  {
    name: 'an interrupted file read',
    events: (runId) => [launch(runId, 'read'), finish(runId, 'InterruptedByRestart'), ended(runId)],
    uncertain: [],
  },
  {
    name: 'an interrupted command',
    events: (runId) => [launch(runId), finish(runId, 'InterruptedByRestart'), ended(runId)],
    uncertain: ['exec_command call, interrupted by a restart'],
  },
  {
    name: 'a call without a receipt',
    events: (runId) => [
      {
        _tag: 'ItemCompleted',
        runId,
        responseId: ResponseId.make('response'),
        item: { _tag: 'ToolCall', name: 'exec', arguments: 'build()', toolCallId: call },
      },
      { _tag: 'ToolCallStarted', runId, toolCallId: call },
      ended(runId),
    ],
    uncertain: [unread],
  },
  {
    name: 'a cell without an end',
    events: (runId) => [{ _tag: 'CellStarted', runId, toolCallId: call, cellId }, userStops(runId)],
    uncertain: [unread],
  },
  {
    name: 'a worker without a receipt',
    events: (runId) => [
      { _tag: 'TaskDelegated', worker, runId, toolCallId: call, task: 'Build' },
      ended(runId),
    ],
    uncertain: ['worker "compiler", stopped without a confirmed result'],
  },
] satisfies ReadonlyArray<{
  name: string
  events: (runId: RunId) => ReadonlyArray<ThreadEventData>
  uncertain: ReadonlyArray<string>
}>

test.each(stops)(
  'the question about a stopped owner states the doubt left by $name',
  ({ events, uncertain }) =>
    run(
      Effect.gen(function* () {
        const { answer, read, recover, task } = yield* suspendedWork(events)

        expect(yield* recover()).toMatchObject(proposes(uncertain))

        yield* answer()

        expect(yield* recover()).toMatchObject({ _tag: 'Opened', receipt: { task } })
        expect(yield* read).toMatchObject({ ready: [task], stopped: [] })
      }),
    ),
)

test('a cancelled launch with no session receipt is a doubt, because the command can still run', () =>
  run(
    Effect.gen(function* () {
      const { recover } = yield* suspendedWork((runId) => [
        launch(runId),
        finish(runId, 'Cancelled'),
        userStops(runId),
      ])

      expect(yield* recover()).toMatchObject(
        proposes([expect.stringContaining('exec_command call')]),
      )
    }),
  ))

const cancelledWorker = (runId: RunId): ReadonlyArray<ThreadEventData> => [
  { _tag: 'TaskDelegated', worker, runId, toolCallId: call, task: 'Build' },
  { _tag: 'TaskFinished', runId, toolCallId: call },
  { _tag: 'ToolCallFinished', runId, toolCallId: call, outcome: { _tag: 'Cancelled' } },
  userStops(runId),
]

const unconfirmed = 'worker "compiler", stopped without a confirmed result'

test('a missing worker receipt is a doubt until the non-delivery is confirmed', () =>
  run(
    Effect.gen(function* () {
      const { answer, database, target, store, recover } = yield* suspendedWork(cancelledWorker)

      expect(yield* recover()).toMatchObject(proposes([unconfirmed]))

      const record = makeWorkerWithdrawals(database, {}, { settingUp: () => false }, store.read)

      yield* record(target, yield* store.read(target))

      expect(yield* recover()).toMatchObject(proposes([]))

      yield* answer()

      expect(yield* recover()).toMatchObject({ receipt: { revision: 7 } })
    }),
  ))

test('an approval does not cover a worker command that appears later and has not exited', () =>
  run(
    Effect.gen(function* () {
      const { answer, store, recover } = yield* suspendedWork(cancelledWorker)

      yield* answer()

      yield* store.appendBatch(worker, [
        ...startedInput(InputId.make('task:build'), workerRun),
        { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 11 },
      ])

      const busy = { reason: 'Busy', work: ['command 11 of worker "compiler"'] }

      expect(yield* Effect.flip(recover())).toMatchObject(busy)

      yield* store.append(worker, userStops(workerRun))

      expect(yield* Effect.flip(recover())).toMatchObject(busy)

      yield* store.append(worker, {
        _tag: 'CommandSessionClosed',
        runId: workerRun,
        sessionId: 11,
        reason: 'Exited',
      })

      expect(yield* recover()).toMatchObject(proposes([]))

      yield* answer(undefined, 'again')

      expect(yield* recover()).toMatchObject({ receipt: { revision: 7 } })
    }),
  ))
