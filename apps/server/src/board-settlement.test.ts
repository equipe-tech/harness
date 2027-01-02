import { expect, test } from 'bun:test'

import { projectWorkerReply } from '@harness/agent-loop/task-delegation'
import { residentDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer, Option } from 'effect'
import { SqlClient } from 'effect/sql'

import { noCancellation, question, questionAsked, workerRun } from './delegated-tasks.fixture.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { timed } from './room-delivery.fixture.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { reservedBoard, withTeam } from './team-board.fixture.ts'
import { makeTeamBoard } from './team-board.ts'
import { ended, startedTests, userStops } from './thread-requests.events.fixture.ts'
import { makeThreadRequests } from './thread-requests.ts'

type Team = Effect.Success<typeof reservedBoard>

const previous = RunId.make('previous')

const claim = Effect.fnUntraced(function* (
  { board, plan, reservation }: Team,
  owner: Team['plan'] = plan,
) {
  const { objective } = reservation

  yield* board.mutate(plan('create'), {
    action: { _tag: 'Create', tasks: [{ title: 'Compile', expected: 'Artifact', needs: [] }] },
  })

  const claimed = yield* board.mutate(owner('claim'), {
    action: { _tag: 'Claim' },
  })

  const task = yield* Effect.fromNullishOr(claimed.task)
  const attempt = yield* Effect.fromNullishOr(claimed.attempt)
  const { threadId, runId } = owner('claim')

  const complete = (target = board) =>
    target.mutate(owner('complete'), {
      action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Artifact' },
    })

  const held = (work: ReadonlyArray<string>, reason = 'Uncertain') =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(complete())).toMatchObject({ reason, work })

      expect(yield* board.read(plan('check'), objective)).toMatchObject({
        revision: 4,
        ready: [],
        tasks: [{ id: task, state: { _tag: 'Claimed', member: threadId, run: runId, attempt } }],
      })
    })

  return { objective, complete, held, runId, task, attempt }
})

test('a command from before the claim neither holds nor suspends the task, unlike a later one', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* reservedBoard
      const { target, store, review, asSource, asTarget } = team

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('previous'), previous),
        { _tag: 'CommandSessionOpened', runId: previous, sessionId: 20 },
        { _tag: 'CommandSessionOpened', runId: previous, sessionId: 21 },
        ended(previous),
      ])

      yield* team.accept()

      yield* Effect.gen(function* () {
        const { held, complete, runId } = yield* claim(team, review)

        yield* store.appendBatch(target, [lost(21), startedTests(runId, 22)])

        yield* held(['command "Tests"'], 'Busy')

        yield* store.append(target, {
          _tag: 'CommandSessionClosed',
          runId,
          sessionId: 22,
          reason: 'Exited',
        })

        expect(yield* complete()).toMatchObject({ revision: 5 })
      }).pipe(asSource, asTarget)
    }),
  ))

test('claiming the own task again accepts doubtful work but not work that is still open', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, source, store } = team
      const { runId, held, task } = yield* claim(team)
      const again = { _tag: 'Claim', task } as const

      yield* store.append(source, { _tag: 'CommandSessionOpened', runId, sessionId: 30 })

      expect(yield* Effect.flip(board.mutate(plan('early'), { action: again }))).toMatchObject({
        reason: 'Busy',
        work: ['command 30'],
      })

      yield* store.appendBatch(source, [
        { _tag: 'CommandSessionClosed', runId, sessionId: 30, reason: 'Exited' },
        delegate(runId),
        ...close(runId, { _tag: 'Failed', message: 'Worker failed' }),
      ])

      yield* held([unconfirmed])

      const receipt = yield* board.mutate(plan('again'), { action: again })
      const fresh = yield* Effect.fromNullishOr(receipt.attempt)

      const settle = board.mutate(plan('settle'), {
        action: { _tag: 'Release', task, attempt: fresh },
      })

      expect(yield* settle).toMatchObject({ revision: 6, task })
    }),
  ))

const worker = ThreadId.make('compiler')
const toolCallId = ToolCallId.make('build')
const input = InputId.make('task:build')
const unconfirmed = 'worker "compiler", stopped without a confirmed result'

const delegate = (runId: RunId) => ({
  _tag: 'TaskDelegated' as const,
  runId,
  worker,
  toolCallId,
  task: 'Compile',
})

const close = (runId: RunId, outcome: ToolOutcome): ReadonlyArray<ThreadEventData> => [
  { _tag: 'TaskFinished', runId, toolCallId },
  { _tag: 'ToolCallFinished', runId, toolCallId, outcome },
]

test('a delegated task that has not reached its worker is open work, even for a new claim', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, plan, source, store } = team
      const { runId, task, complete } = yield* claim(team)

      yield* store.append(source, delegate(runId))

      const again = board.mutate(plan('again'), {
        action: { _tag: 'Claim', task },
      })

      const outcomes = yield* Effect.forEach([complete(), again], (change) =>
        Effect.match(change, { onFailure: ({ reason }) => reason, onSuccess: () => 'Accepted' }),
      )

      expect(outcomes).toEqual(['Busy', 'Busy'])
    }),
  ))

const reused = ({ store }: Team, sessionId: number, events: ReadonlyArray<ThreadEventData> = []) =>
  store.appendBatch(worker, [
    ...startedInput(InputId.make('task:prepare'), previous),
    { _tag: 'CommandSessionOpened', runId: previous, sessionId },
    ...events,
    ended(previous),
  ])

const lost = (sessionId: number) =>
  ({ _tag: 'CommandSessionClosed', runId: previous, sessionId, reason: 'Lost' }) as const

const settledWorker = Effect.fnUntraced(function* (
  { store, source }: Team,
  runId: RunId,
  events: ReadonlyArray<ThreadEventData>,
) {
  yield* store.append(source, delegate(runId))

  yield* store.appendBatch(worker, [...startedInput(input, workerRun, 'Compile'), ...events])

  const reply = Option.getOrThrow(
    projectWorkerReply(yield* store.read(worker), { worker, inputId: input }),
  )

  yield* store.appendBatch(source, close(runId, reply.outcome))
})

test.each(['ended', 'cancelled'])(
  'losing a command of a worker leaves the work in doubt after its run is %s',
  (mode) =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { runId, held } = yield* claim(team)

        yield* settledWorker(team, runId, [
          { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 11 },
          lost(11),
          mode === 'cancelled' ? userStops(workerRun) : ended(workerRun),
        ])

        yield* held(['command 11, lost before it reported a result, in worker "compiler"'])
      }),
    ),
)

test('a worker that lost a command before the claim still settles its new work', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      yield* reused(team, 10, [lost(10)])

      const { runId, complete } = yield* claim(team)

      yield* settledWorker(team, runId, [
        { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 11 },
        { _tag: 'CommandSessionClosed', runId: workerRun, sessionId: 11, reason: 'Exited' },
        ended(workerRun),
      ])

      expect(yield* Effect.result(complete())).toMatchObject({
        _tag: 'Success',
        success: { revision: 5 },
      })
    }),
  ))

test('a failed reply from a paused worker holds completion until that run actually stops', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { runId, held, complete } = yield* claim(team)
      const { store, source } = team

      yield* store.append(source, delegate(runId))

      yield* store.appendBatch(worker, [
        ...startedInput(input, workerRun, 'Compile'),
        { _tag: 'RunPaused', runId: workerRun, reason: 'RateLimited', message: 'Paused' },
      ])

      yield* store.appendBatch(
        source,
        close(runId, { _tag: 'Failed', message: 'Worker compiler stopped: Paused' }),
      )

      yield* held([unconfirmed])

      yield* store.append(worker, userStops(workerRun))

      expect(yield* complete()).toMatchObject({ revision: 5 })
    }),
  ))

const reconcile = (team: Team, refusal?: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const resumed = yield* Deferred.make<ThreadId>()

      const tasks = yield* makeDelegatedTasks(team.database, threadCatalogLayer(team.database), {
        ...noCancellation,
        checkouts: {
          ...noCancellation.checkouts,
          startFailure: () => Effect.succeed(refusal),
        },
        isRunning: () => false,
        submit: () => Effect.die('Closed calls must not be delivered'),
        resume: (thread) => Effect.asVoid(Deferred.succeed(resumed, thread)),
      })

      yield* Effect.forkScoped(tasks.watch)

      expect(yield* Deferred.await(resumed)).toBe(team.source)
    }),
  )

test('a cancelled call without a worker receipt requires a delivery check that survives reopening', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { runId, held, complete } = yield* claim(team)
      const { store, source } = team

      yield* store.appendBatch(source, [delegate(runId), ...close(runId, { _tag: 'Cancelled' })])

      yield* held([unconfirmed])

      yield* reconcile(team)

      expect(yield* store.read(worker)).toEqual([])

      const next = ToolCallId.make('repeat')

      yield* store.appendBatch(source, [
        { ...delegate(runId), toolCallId: next },
        { _tag: 'TaskFinished', runId, toolCallId: next },
        { _tag: 'ToolCallFinished', runId, toolCallId: next, outcome: { _tag: 'Cancelled' } },
      ])

      yield* held([unconfirmed])

      yield* reconcile(team)

      expect(yield* complete(yield* team.reopen())).toMatchObject({ revision: 5 })
    }),
  ))

test('a failed reply without a delivery receipt is not evidence of a pre-delivery stop', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { runId, held } = yield* claim(team)

      yield* team.store.appendBatch(team.source, [
        delegate(runId),
        ...close(runId, { _tag: 'Failed', message: 'Worker failed' }),
      ])

      yield* reconcile(team)

      yield* held([unconfirmed])
    }),
  ))

test('a failed isolated call requires a confirmed checkout refusal before non-delivery settles it', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { runId, held, complete } = yield* claim(team)

      yield* team.store.appendBatch(team.source, [
        { ...delegate(runId), isolation: { base: 'base' } },
        ...close(runId, { _tag: 'Failed', message: 'Could not create the checkout' }),
      ])

      yield* reconcile(team)

      yield* held([unconfirmed])

      yield* reconcile(team, 'Could not create the checkout')

      expect(yield* complete()).toMatchObject({ revision: 5 })
    }),
  ))

const refusedAnswer = (team: Team, runId: RunId) => {
  const answer = ToolCallId.make('answer')

  return team.store.appendBatch(team.source, [
    delegate(runId),
    {
      _tag: 'TaskAsked',
      runId,
      toolCallId,
      questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
    },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: 'Which file?' },
    },
    { _tag: 'WorkerMessaged', runId, worker, toolCallId: answer, text: 'The README.' },
    { _tag: 'TaskFinished', runId, toolCallId },
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: answer,
      outcome: {
        _tag: 'Failed',
        message: 'Worker compiler is no longer waiting for an answer.',
      },
    },
  ])
}

test('a failed message with no delivery receipt cannot settle an answered question', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { runId, held } = yield* claim(team)

      yield* team.store.appendBatch(worker, [
        ...startedInput(input, workerRun, 'Compile'),
        ...questionAsked,
        {
          _tag: 'ToolCallFinished',
          runId: workerRun,
          toolCallId: question,
          outcome: { _tag: 'Completed', content: 'The README.' },
        },
        ended(workerRun),
      ])

      yield* refusedAnswer(team, runId)

      yield* reconcile(team)

      yield* held([unconfirmed])
    }),
  ))

test('an answer refused after the worker stopped does not require an impossible answer receipt', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { runId, held, complete } = yield* claim(team)

      yield* team.store.appendBatch(worker, [
        ...startedInput(input, workerRun, 'Compile'),
        ...questionAsked,
        {
          _tag: 'ToolCallFinished',
          runId: workerRun,
          toolCallId: question,
          outcome: { _tag: 'Cancelled' },
        },
        userStops(workerRun),
      ])

      yield* refusedAnswer(team, runId)

      yield* held([unconfirmed])

      yield* reconcile(team)

      expect(yield* complete()).toMatchObject({ revision: 5 })
    }),
  ))

test('completing a task before the server connects does not hold the writer', () =>
  run(
    Effect.gen(function* () {
      const team = yield* reservedBoard
      const { database, plan, source, asSource } = team
      const { runId, task, attempt } = yield* asSource(claim(team))

      yield* settledWorker(team, runId, [ended(workerRun)])

      yield* Effect.gen(function* () {
        const { service } = yield* makeThreadRequests(database, team.authority, undefined, true)

        const sql = Context.get(
          yield* Layer.build(threadDatabaseWriter(database)),
          SqlClient.SqlClient,
        )

        yield* service
          .execute(plan('complete'), 'work_board', {
            action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Artifact' },
          })
          .pipe(asSource, Effect.forkScoped)

        yield* Effect.sleep('200 millis')

        const saved = yield* sql`UPDATE threads SET title = 'Saved' WHERE id = ${source}`.pipe(
          Effect.timeoutOption('5 seconds'),
        )

        expect(Option.isSome(saved)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('a stop during delivery waits for the worker that accepted the input under the permit', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { runId, held, complete } = yield* claim(team)
      const { database, source, store } = team
      const delivering = yield* Deferred.make<void>()
      const accept = yield* Deferred.make<void>()
      const stopping = yield* Deferred.make<ThreadId>()

      const tasks = yield* makeDelegatedTasks(database, threadCatalogLayer(database), {
        ...noCancellation,
        isRunning: (thread) => thread === source,
        resume: () => Effect.void,
        submit: ({ id, inputId, text }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(delivering, undefined)

            yield* Deferred.await(accept)

            yield* store.appendBatch(id, startedInput(inputId, workerRun, text)).pipe(Effect.orDie)

            return inputId
          }),
        cancel: (id) => Effect.andThen(Deferred.succeed(stopping, id), Effect.succeedNone),
      })

      yield* store.append(source, delegate(runId))

      yield* Effect.forkScoped(tasks.watch)

      yield* Deferred.await(delivering)

      yield* store.appendBatch(source, close(runId, { _tag: 'Cancelled' }))

      tasks.taskFinished(source, runId)

      yield* tasks.wake

      yield* held([unconfirmed])

      yield* Deferred.succeed(accept, undefined)

      expect(yield* Deferred.await(stopping)).toBe(worker)

      yield* held([unconfirmed])

      yield* store.append(worker, userStops(workerRun))

      expect(yield* complete()).toMatchObject({ revision: 5 })
    }),
  ))

const commandIds = () => Effect.succeed(new Set<number>())

test('a worker command that died with the server is a doubt that the owner can settle', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { authority, database, plan } = team
      const { runId, held, task } = yield* claim(team)

      yield* settledWorker(team, runId, [
        { _tag: 'CommandSessionOpened', runId: workerRun, sessionId: 11 },
        ended(workerRun),
      ])

      yield* held(['command 11 of worker "compiler"'], 'Busy')

      const restarted = yield* makeTeamBoard(database, authority, undefined, commandIds)
      const again = { action: { _tag: 'Claim', task } }

      expect(yield* restarted.planning(plan('again'), again, true)).toMatchObject({ revision: 5 })
    }),
  ))
