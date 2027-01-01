import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { projectWorkerReply } from '@harness/agent-loop/task-delegation'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { threadCatalogLayer } from '@harness/thread-runtime/thread-runtime'
import { Deferred, Effect, Option } from 'effect'

import { noCancellation, question, questionAsked, workerRun } from './delegated-tasks.fixture.ts'
import { makeDelegatedTasks } from './delegated-tasks.ts'
import { timed } from './room-delivery.fixture.ts'
import { startedInput } from './scenario.test-utils.ts'
import { reservedBoard, withTeam } from './team-board.fixture.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'

type Team = Effect.Success<typeof reservedBoard>

const claim = Effect.fnUntraced(function* (
  { board, plan, reservation }: Team,
  owner: Team['plan'] = plan,
) {
  const { objective, revision } = reservation

  yield* board.mutate(plan('create'), {
    objective,
    revision,
    action: { _tag: 'Create', title: 'Compile', expected: 'Artifact', needs: [] },
  })

  const claimed = yield* board.mutate(owner('claim'), {
    objective,
    revision: 3,
    action: { _tag: 'Claim' },
  })

  const task = yield* Effect.fromNullishOr(claimed.task)
  const attempt = yield* Effect.fromNullishOr(claimed.attempt)
  const { threadId, runId } = owner('claim')

  const complete = (target = board) =>
    target.mutate(owner('complete'), {
      objective,
      revision: 4,
      action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Artifact' },
    })

  const held = Effect.gen(function* () {
    expect(yield* Effect.flip(complete())).toMatchObject({ reason: 'Busy' })

    expect(yield* board.read(plan('check'), objective)).toMatchObject({
      revision: 4,
      ready: [],
      tasks: [{ id: task, state: { _tag: 'Claimed', member: threadId, run: runId, attempt } }],
    })
  })

  return { objective, complete, held, runId, task, attempt }
})

test('a saved watch alone holds a claim until cancellation and the same completion can retry', () =>
  withTeam((team) =>
    Effect.gen(function* () {
      const { board, review, plan, target, sql } = team
      const { objective, complete, held, runId, task, attempt } = yield* claim(team, review)
      const watches = savedWatches(sql)

      expect(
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
        }),
      ).toBe(true)

      yield* held

      yield* watches.cancel(target, 901)

      expect(yield* complete()).toMatchObject({ revision: 5, task })

      expect(yield* board.read(plan('done'), objective)).toMatchObject({
        revision: 5,
        tasks: [
          {
            id: task,
            state: { _tag: 'Completed', attempt, result: 'Built', evidence: 'Artifact' },
          },
        ],
      })
    }),
  ))

const reusedSession = Effect.gen(function* () {
  const team = yield* reservedBoard
  const previous = RunId.make('previous')

  yield* team.store.appendBatch(team.target, [
    ...startedInput(InputId.make('previous'), previous),
    { _tag: 'CommandSessionOpened', runId: previous, sessionId: 20 },
    { _tag: 'CommandSessionClosed', runId: previous, sessionId: 20, reason: 'Lost' },
    { _tag: 'CommandSessionOpened', runId: previous, sessionId: 21 },
    ended(previous),
  ])

  yield* team.accept()

  return { team, previous }
})

test('a session opened in an earlier run of the same thread holds completion until exit', () =>
  timed(
    Effect.gen(function* () {
      const { team } = yield* reusedSession
      const { target, store, review, asSource, asTarget } = team

      yield* Effect.gen(function* () {
        const { held, complete, runId } = yield* claim(team, review)

        yield* held

        yield* store.append(target, {
          _tag: 'CommandSessionClosed',
          runId,
          sessionId: 21,
          reason: 'Exited',
        })

        expect(yield* complete()).toMatchObject({ revision: 5 })
      }).pipe(asSource, asTarget)
    }),
  ))

test('losing a reused command suspends only the live claim even when recovery names the opener', () =>
  timed(
    Effect.gen(function* () {
      const { team, previous } = yield* reusedSession
      const { target, store, review, plan, asSource, asTarget } = team

      yield* Effect.gen(function* () {
        const { objective, task, attempt, runId } = yield* claim(team, review)

        yield* store.append(target, {
          _tag: 'CommandSessionClosed',
          runId: previous,
          sessionId: 21,
          reason: 'Lost',
        })

        const board = yield* team.reopen()
        const change = { objective, revision: 5 }

        expect(yield* board.read(plan('read'), objective)).toMatchObject({
          revision: 5,
          ready: [],
          tasks: [{ id: task, state: { _tag: 'Suspended', member: target, attempt, run: runId } }],
        })

        const complete = board.mutate(review('finish'), {
          ...change,
          action: { _tag: 'Complete', task, attempt, result: 'Built', evidence: 'Artifact' },
        })

        const release = board.mutate(review('release'), {
          ...change,
          action: { _tag: 'Release', task, attempt },
        })

        const reassign = board.mutate(plan('take'), { ...change, action: { _tag: 'Claim', task } })

        expect(yield* Effect.flip(complete)).toMatchObject({ reason: 'NotOwner' })
        expect(yield* Effect.flip(release)).toMatchObject({ reason: 'NotOwner' })
        expect(yield* Effect.flip(reassign)).toMatchObject({ reason: 'NotReady' })
      }).pipe(asSource, asTarget)
    }),
  ))

const worker = ThreadId.make('compiler')
const toolCallId = ToolCallId.make('build')
const input = InputId.make('task:build')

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

test.each(['ended', 'cancelled', 'exited'])(
  'a reused worker session needs a confirmed exit before settlement: %s',
  (mode) =>
    withTeam((team) =>
      Effect.gen(function* () {
        const { store, source } = team
        const previous = RunId.make('previous')

        yield* store.appendBatch(worker, [
          ...startedInput(InputId.make('task:prepare'), previous),
          { _tag: 'CommandSessionOpened', runId: previous, sessionId: 10 },
          { _tag: 'CommandSessionClosed', runId: previous, sessionId: 10, reason: 'Lost' },
          { _tag: 'CommandSessionOpened', runId: previous, sessionId: 11 },
          ended(previous),
        ])

        const { runId, objective, task, attempt, complete } = yield* claim(team)

        yield* store.append(source, delegate(runId))

        yield* store.appendBatch(worker, [
          ...startedInput(input, workerRun, 'Compile'),
          mode === 'exited'
            ? { _tag: 'CommandSessionClosed', runId: workerRun, sessionId: 11, reason: 'Exited' }
            : { _tag: 'CommandSessionClosed', runId: previous, sessionId: 11, reason: 'Lost' },
          mode === 'cancelled' ? userStops(workerRun) : ended(workerRun),
        ])

        const reply = Option.getOrThrow(
          projectWorkerReply(yield* store.read(worker), { worker, inputId: input }),
        )

        yield* store.appendBatch(source, close(runId, reply.outcome))

        const exited = mode === 'exited'

        expect(yield* Effect.result(complete())).toMatchObject(
          exited ? { _tag: 'Success' } : { _tag: 'Failure', failure: { reason: 'Busy' } },
        )

        expect(yield* team.board.read(team.plan('read'), objective)).toMatchObject({
          revision: exited ? 5 : 4,
          ready: [],
          tasks: [{ id: task, state: { _tag: exited ? 'Completed' : 'Claimed', attempt } }],
        })
      }),
    ),
)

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

      yield* held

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

      yield* held

      yield* reconcile(team)

      expect(yield* store.read(worker)).toEqual([])

      const next = ToolCallId.make('repeat')

      yield* store.appendBatch(source, [
        { ...delegate(runId), toolCallId: next },
        { _tag: 'TaskFinished', runId, toolCallId: next },
        { _tag: 'ToolCallFinished', runId, toolCallId: next, outcome: { _tag: 'Cancelled' } },
      ])

      yield* held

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

      yield* held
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

      yield* held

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

      yield* held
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

      yield* held

      yield* reconcile(team)

      expect(yield* complete()).toMatchObject({ revision: 5 })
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

      yield* held

      yield* Deferred.succeed(accept, undefined)

      expect(yield* Deferred.await(stopping)).toBe(worker)

      yield* held

      yield* store.append(worker, userStops(workerRun))

      expect(yield* complete()).toMatchObject({ revision: 5 })
    }),
  ))
