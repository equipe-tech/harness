import { expect, test } from 'bun:test'

import { savedWaits, savedWatches } from '@harness/agent-loop/background-waits'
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

const approved = Effect.fnUntraced(function* (
  room: Effect.Success<typeof invited>,
  runId = reviewer,
  interruptedRun?: RunId,
) {
  const { store, source, target, board, plan, asSource, asTarget, wait, reopen } = room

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

  if (runId === interruptedRun) {
    yield* interrupted(room, runId)
  }

  yield* wait(runId, 44)

  const command = { revision: 5, action: { _tag: 'Recover', task, attempt } } as const
  const propose = plan('propose')
  const result = yield* asSource(board.recoverAttempt(propose, command))

  if (result._tag !== 'Confirm') {
    return yield* Effect.die('Missing question')
  }

  const questions = [result.question]
  const identity = { toolCallId: propose.toolCallId, runId: propose.runId }

  const asked = yield* store.append(source, {
    _tag: 'QuestionAsked',
    ...identity,
    team: result.proposal,
    questions,
  })

  const reply = { _tag: 'Answered', answers: [{ choices: ['Reopen this task'] }] } as const
  const text = replyText(questions, reply)

  yield* store.appendBatch(
    source,
    [
      {
        _tag: 'QuestionAnswered',
        ...identity,
        inputId: InputId.make('approve'),
        text,
        reply,
        teamQuestionSequence: asked.sequence,
      },
      { _tag: 'ToolCallFinished', ...identity, outcome: { _tag: 'Completed', content: text } },
    ],
    undefined,
    { coordination: { source, peerProposal: result.proposal } },
  )

  const recover = Effect.gen(function* () {
    const restarted = yield* reopen()

    return yield* asSource(restarted.recoverAttempt(plan('recover'), command))
  })

  const held = Effect.gen(function* () {
    expect(yield* Effect.result(recover)).toMatchObject({
      _tag: 'Failure',
      failure: { reason: 'Busy' },
    })

    const claimAgain = board.planning(
      plan('reclaim'),
      { revision: 5, action: { _tag: 'Claim', task } },
      true,
    )

    expect(yield* Effect.flip(asSource(claimAgain))).toMatchObject({ reason: 'NotReady' })

    expect(yield* asSource(board.planning(plan('inspect')))).toMatchObject({
      revision: 5,
      ready: [],
      tasks: [{ id: task, state: { _tag: 'Suspended', attempt, run: runId, member: target } }],
    })
  })

  return { recover, held, task, attempt }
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

test('a consumed invitation wait still holds the claim through the report and its worker command', () =>
  run(
    Effect.gen(function* () {
      const room = yield* invited
      const { store, target, report, board, asSource, plan } = room
      const { held, recover, task, attempt } = yield* approved(room)

      yield* held

      const accept = yield* report(44, first)

      yield* held

      yield* accept

      yield* held

      yield* delegate(room, first)

      yield* store.append(target, ended(first))

      yield* held

      yield* store.append(worker, {
        _tag: 'CommandSessionClosed',
        runId: build,
        sessionId: 31,
        reason: 'Exited',
      })

      expect(yield* recover).toMatchObject({ _tag: 'Opened', receipt: { revision: 6, task } })

      const next = yield* asSource(
        board.planning(
          plan('fresh'),
          {
            revision: 6,
            action: { _tag: 'Claim', task },
          },
          true,
        ),
      )

      expect(next).toMatchObject({ revision: 7, task, attempt: expect.any(String) })
      expect('attempt' in next && next.attempt).not.toBe(attempt)
    }),
  ))

test('a queued report holds the attempt even after the wait row is released, until withdrawal', () =>
  run(
    Effect.gen(function* () {
      const room = yield* invited
      const { store, target, report, sql } = room
      const { held, recover } = yield* approved(room)

      yield* report(44, first)

      yield* savedWaits(sql).release(target, [44])

      yield* held

      const queued = tagged(yield* store.read(target), 'InputQueued')
      const { inputId } = yield* Effect.fromNullishOr(queued.at(-1))

      yield* store.append(target, { _tag: 'InputWithdrawn', inputId })

      expect(yield* recover).toMatchObject({ _tag: 'Opened', receipt: { revision: 6 } })
    }),
  ))

test.each([reviewer, first, second])(
  'an unconfirmed launch in %s remains unsafe after two accepted reports have ended',
  (runId) =>
    run(
      Effect.gen(function* () {
        const room = yield* invited

        const { held } = yield* approved(room, reviewer, runId)

        yield* room.resume(44, first)

        if (runId === first) {
          yield* interrupted(room, first)
        }

        yield* room.wait(first, 45)

        yield* room.resume(45, second)

        if (runId === second) {
          yield* interrupted(room, second)
        }

        yield* room.store.append(room.target, ended(second))

        yield* held
      }),
    ),
)

test('a claim in a follow-up keeps later waits, but does not own unrelated private effects', () =>
  run(
    Effect.gen(function* () {
      const room = yield* invited
      const { store, target, sql, wait, resume } = room

      yield* wait(reviewer, 43)

      yield* resume(43, first)

      const { held, recover } = yield* approved(room, first)

      yield* resume(44, second)

      const watches = savedWatches(sql)

      yield* watches.save({
        threadId: target,
        runId: second,
        id: 901,
        name: 'Check build',
        watch: {
          target: { kind: 'check', command: 'true', interval: 60 },
          startedAt: 1,
          deadline: 4_000_000_000_000,
        },
      })

      yield* store.append(target, ended(second))

      yield* held

      yield* watches.cancel(target, 901)

      yield* store.appendBatch(target, startedInput(InputId.make('private'), third))

      yield* interrupted(room, third)

      yield* delegate(room, third)

      yield* store.append(target, ended(third))

      expect(yield* recover).toMatchObject({ _tag: 'Opened', receipt: { revision: 6 } })
    }),
  ))
