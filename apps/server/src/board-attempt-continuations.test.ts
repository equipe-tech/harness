import { expect, test } from 'bun:test'

import { savedWaits } from '@harness/agent-loop/background-waits'
import { projectCallReply } from '@harness/agent-loop/task-delegation'
import { recoverCells, recoveryEvents } from '@harness/agent-loop/thread-projections'
import { followRequest } from '@harness/agent-loop/thread-requests'
import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Option } from 'effect'

import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { completionBatch } from './completion-batch.ts'
import { makeWorkerAdmission } from './parked-resumption.ts'
import { run, startedInput, tagged } from './scenario.test-utils.ts'
import { ended, startedTests } from './thread-requests.events.fixture.ts'

const first = RunId.make('continuation')
const second = RunId.make('another-report')
const third = RunId.make('last-report')
const worker = ThreadId.make('compiler')
const build = RunId.make('worker-run')
const toolCallId = ToolCallId.make('build')

const invited = Effect.gen(function* () {
  const room = yield* dispatched
  const { store, source, target, receipt, accepted, objective } = room

  const admit = (events: ReadonlyArray<ThreadEventData>, inputId?: InputId) =>
    store.appendBatch(target, events, undefined, {
      coordination: {
        source,
        target,
        invitation: { target, objective, request: receipt.inputId, ...(inputId && { inputId }) },
      },
    })

  expect(yield* admit([receipt])).toHaveLength(1)
  expect(yield* admit([accepted])).toHaveLength(1)

  const wait = (runId: RunId, id: number) =>
    store.appendBatch(target, [
      startedTests(runId, id),
      { _tag: 'RunEnded', runId, waits: [{ id, runId }] },
    ])

  const report = Effect.fnUntraced(function* (id: number, runId: RunId) {
    const { batch, inputId } = completionBatch({
      id: target,
      commands: { pending: () => true, list: () => [] },
      exits: new Map([
        [
          id,
          {
            id,
            name: 'Tests',
            completion: 'resume',
            status: 'completed',
            startedAt: 1,
            finishedAt: 2,
          },
        ],
      ]),
      waits: yield* store.backgroundWaits(target),
      events: yield* store.read(target),
      resumable: true,
      continues: true,
    })

    const input = yield* Effect.fromNullishOr(inputId)

    expect(batch.at(-1)).toMatchObject({ continuation: true, origin: receipt.origin })
    expect(yield* admit(batch, input)).toHaveLength(2)

    return Effect.gen(function* () {
      expect(yield* admit([{ _tag: 'InputAccepted', runId, inputId: input }], input)).toHaveLength(
        1,
      )

      expect(yield* store.backgroundWaits(target)).toHaveLength(0)

      expect(followRequest(receipt.inputId, yield* store.read(target))).toMatchObject({
        _tag: 'Running',
        runId,
        shared: false,
      })
    })
  })

  const resume = (id: number, runId: RunId) => Effect.flatten(report(id, runId))

  return { ...room, wait, report, resume }
})

const claimed = Effect.fnUntraced(function* (
  room: Effect.Success<typeof invited>,
  runId = reviewer,
) {
  const { store, source, target, board, plan, asSource, asTarget, reopen } = room

  yield* asSource(
    board.planning(plan('create'), {
      revision: 2,
      action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
    }),
  )

  const claim = yield* asTarget(
    board.planning(
      { threadId: target, runId, toolCallId: ToolCallId.make('claim') },
      { revision: 3, action: { _tag: 'Claim' } },
      true,
    ),
  )

  if (!('task' in claim) || !claim.task || !claim.attempt) {
    return yield* Effect.die('Missing claim')
  }

  const { task, attempt } = claim
  const command = { revision: 4, action: { _tag: 'Recover', task, attempt } } as const

  const recover = (name = 'recover') =>
    Effect.gen(function* () {
      const restarted = yield* reopen()

      return yield* asSource(restarted.recoverAttempt(plan(name), command))
    })

  const held = Effect.gen(function* () {
    const failure = yield* Effect.flip(recover())

    expect(yield* asSource(board.planning(plan('inspect')))).toMatchObject({
      revision: 4,
      ready: [],
      stopped: [],
      tasks: [{ id: task, state: { _tag: 'Claimed', attempt, run: runId, member: target } }],
    })

    return failure
  })

  const approve = Effect.gen(function* () {
    const { runId: planning, toolCallId: asking } = plan('propose')
    const result = yield* recover(asking)

    if (result._tag !== 'Confirm') {
      return yield* Effect.die('Missing question')
    }

    const questions = [result.question]
    const identity = { toolCallId: asking, runId: planning }

    const asked = yield* store.append(source, {
      _tag: 'QuestionAsked',
      ...identity,
      team: result.proposal,
      questions,
    })

    const reply = { _tag: 'Answered', answers: [{ choices: ['Reopen this task'] }] } as const

    yield* store.append(source, {
      _tag: 'QuestionAnswered',
      ...identity,
      inputId: InputId.make('approve'),
      text: replyText(questions, reply),
      reply,
      teamQuestionSequence: asked.sequence,
    })

    return result.proposal
  })

  return { recover, held, approve, task, attempt }
})

const delegate = Effect.fnUntraced(function* (
  { database, store, target }: Effect.Success<typeof invited>,
  runId: RunId,
) {
  const call = yield* store.append(target, {
    _tag: 'TaskDelegated',
    worker,
    runId,
    toolCallId,
    task: 'Build',
  })

  if (call._tag !== 'TaskDelegated') {
    return yield* Effect.die('Missing delegated task')
  }

  const gate = makeWorkerAdmission(database, true, store.read)(
    target,
    call,
    yield* store.read(target),
  )

  const events = yield* gate.deliver(() =>
    store.appendBatch(worker, [
      ...startedInput(InputId.make('task:build'), build),
      { _tag: 'CommandSessionOpened', runId: build, sessionId: 31 },
      ended(build),
    ]),
  )

  if (typeof events === 'string') {
    return yield* Effect.die(events)
  }

  const { outcome } = Option.getOrThrow(projectCallReply(events, call))

  yield* store.appendBatch(target, [
    { _tag: 'TaskFinished', runId, toolCallId },
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome },
  ])
})

const interrupted = Effect.fnUntraced(function* (
  { store, target }: Effect.Success<typeof invited>,
  runId: RunId,
) {
  const cellId = CellId.make('interrupted')

  yield* store.appendBatch(target, [
    { _tag: 'CellStarted', runId, toolCallId: ToolCallId.make('script'), cellId },
    {
      _tag: 'ToolCallStarted',
      runId,
      toolCallId,
      nested: { cellId, line: 1, name: 'exec_command', arguments: { cmd: 'make' } },
    },
  ])

  const events = yield* store.read(target)

  yield* store.appendBatch(target, [...recoveryEvents(events), ...recoverCells(events)])
})

const busy = { reason: 'Busy' }

test('a consumed invitation wait still holds the claim through the report and its worker command', () =>
  run(
    Effect.gen(function* () {
      const room = yield* invited
      const { store, target, wait, report, board, asSource, plan } = room
      const { held, recover, approve, task, attempt } = yield* claimed(room)

      yield* wait(reviewer, 44)

      expect(yield* held).toMatchObject(busy)

      const accept = yield* report(44, first)

      expect(yield* held).toMatchObject(busy)

      yield* accept

      expect(yield* room.asTarget(held)).toMatchObject(busy)

      yield* delegate(room, first)

      yield* store.append(target, ended(first))

      expect(yield* Effect.flip(recover())).toMatchObject({
        reason: 'Busy',
        work: ['command 31 of worker "compiler"'],
      })

      yield* store.append(worker, {
        _tag: 'CommandSessionClosed',
        runId: build,
        sessionId: 31,
        reason: 'Exited',
      })

      expect(yield* approve).toMatchObject({ _tag: 'Recover', uncertain: [] })

      expect(yield* recover()).toMatchObject({ _tag: 'Opened', receipt: { revision: 5, task } })

      const next = yield* asSource(
        board.planning(plan('fresh'), { revision: 5, action: { _tag: 'Claim', task } }, true),
      )

      expect(next).toMatchObject({ revision: 6, task, attempt: expect.any(String) })
      expect('attempt' in next && next.attempt).not.toBe(attempt)
    }),
  ))

test('a queued report holds the attempt even after the wait row is released, until withdrawal', () =>
  run(
    Effect.gen(function* () {
      const room = yield* invited
      const { store, target, wait, report, sql } = room
      const { held, recover } = yield* claimed(room)

      yield* wait(reviewer, 44)

      yield* report(44, first)

      yield* savedWaits(sql).release(target, [44])

      expect(yield* held).toMatchObject(busy)

      const queued = tagged(yield* store.read(target), 'InputQueued')
      const { inputId } = yield* Effect.fromNullishOr(queued.at(-1))

      yield* store.append(target, { _tag: 'InputWithdrawn', inputId })

      expect(yield* recover()).toMatchObject({ _tag: 'Confirm', proposal: { uncertain: [] } })
    }),
  ))

test('an unconfirmed launch in the claiming run stays in doubt after two accepted reports have ended', () =>
  run(
    Effect.gen(function* () {
      const room = yield* invited
      const { recover } = yield* claimed(room)

      yield* interrupted(room, reviewer)

      yield* room.wait(reviewer, 44)

      yield* room.resume(44, first)

      yield* room.wait(first, 45)

      yield* room.resume(45, second)

      yield* room.store.append(room.target, ended(second))

      expect(yield* recover()).toMatchObject({
        _tag: 'Confirm',
        proposal: { uncertain: ['exec_command call, interrupted by a restart'] },
      })
    }),
  ))

test('a claim in a follow-up answers for every later run, but not for work from before it', () =>
  run(
    Effect.gen(function* () {
      const room = yield* invited
      const { store, target, wait, resume } = room

      yield* interrupted(room, reviewer)

      yield* wait(reviewer, 43)

      yield* resume(43, first)

      const { held, recover } = yield* claimed(room, first)

      yield* wait(first, 44)

      expect(yield* held).toMatchObject(busy)

      yield* resume(44, second)

      yield* store.append(target, ended(second))

      expect(yield* recover()).toMatchObject({ _tag: 'Confirm', proposal: { uncertain: [] } })

      yield* store.appendBatch(target, startedInput(InputId.make('private'), third))

      yield* delegate(room, third)

      yield* store.append(target, ended(third))

      expect(yield* Effect.flip(recover())).toMatchObject({
        reason: 'Busy',
        work: ['command 31 of worker "compiler"'],
      })
    }),
  ))
