import { expect, test } from 'bun:test'

import { BoardReceipt } from '@harness/contracts/board'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Schema, Stream } from 'effect'

import { hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { answer, pendingQuestion } from './board-consent.fixture.ts'
import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { completionBatch } from './completion-batch.ts'
import { timed } from './room-delivery.fixture.ts'
import { reply, resultOf, run, startedInput, tagged, threadProject } from './scenario.test-utils.ts'
import { planningServer, reservedBoard } from './team-board.fixture.ts'
import {
  ended,
  fromPeer,
  queuedOutcome,
  sent,
  startedTests,
} from './thread-requests.events.fixture.ts'
import { completed, names, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const create = { _tag: 'Create', title: 'Repair', expected: 'Green build', needs: [] }
const result = { _tag: 'Complete', result: 'Repaired', evidence: 'Build passed' }

const claiming = [
  turn('open_team', 'open', {}),
  turn('plan_board', 'create', { revision: 1, action: create }),
  turn('work_board', 'claim', { revision: 2, action: { _tag: 'Claim' } }),
]

const finish: Turn = (request) => {
  const { revision, task, attempt } = receipt(completed(request, 'claim'))

  return turn('work_board', 'finish', {
    revision,
    action: { ...result, task: task ?? '', attempt: attempt ?? '' },
  })(request)
}

const message = (inputId: string, text: string) => ({ inputId: InputId.make(inputId), text })
const request = message('plan', 'Have a team repair the import.')
const correction = message('steer', 'The cause is the lockfile. Keep going.')

test('a second message after the run lets the agent finish the task that it already holds', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const turns = [...claiming, reply('Working on it.'), finish, reply('Repaired.')]
      const server = yield* planningServer(fixture, turns)
      const { execution, provider } = server

      yield* execution.submit({ id, ...request })

      yield* runsEnded(server, id, 1)

      yield* execution.submit({ id, ...correction })

      yield* runsEnded(server, id, 2)

      expect(names(provider.requestAt(4))).toContain('work_board')

      expect(resultOf(provider.requestAt(5), 'finish')?.outcome).toMatchObject({
        _tag: 'Completed',
      })
    }),
  ))

test('a message in the middle of the run keeps the Board and the claimed task', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const streaming = yield* Deferred.make<void>()
      const turns = [...claiming, () => hold(streaming), finish, reply('Repaired.')]
      const server = yield* planningServer(fixture, turns)
      const { execution, provider } = server

      yield* execution.submit({ id, ...request })

      yield* Deferred.await(streaming)

      yield* execution.submit({ id, ...correction })

      yield* runsEnded(server, id, 1)

      expect(provider.requestAt(4).runId).toBe(provider.requestAt(3).runId)
      expect(names(provider.requestAt(4))).toContain('work_board')

      expect(resultOf(provider.requestAt(5), 'finish')?.outcome).toMatchObject({
        _tag: 'Completed',
      })
    }),
  ))

test('an answer to an ordinary question keeps the Board in the run that asked', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id, database } = fixture
      const ask = turn('ask', 'ask', { questions: [{ question: 'Which lockfile?' }] })
      const server = yield* planningServer(fixture, [...claiming, ask, finish, reply('Done.')])
      const { execution, provider } = server

      yield* execution.submit({ id, ...request })

      yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      const pending = yield* pendingQuestion({ database, source: id }, server)

      yield* execution.submit(
        answer(id, pending, { _tag: 'Answered', answers: [{ choices: [], text: 'bun.lock' }] }),
      )

      yield* runsEnded(server, id, 1)

      expect(names(provider.requestAt(4))).toContain('work_board')

      expect(resultOf(provider.requestAt(5), 'finish')?.outcome).toMatchObject({
        _tag: 'Completed',
      })
    }),
  ))

test('a message to an agent that waits on the Board joins its run instead of replacing it', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id } = fixture
      const listen = turn('wait_board', 'listen', { until: 'Help' })
      const server = yield* planningServer(fixture, [...claiming, listen, finish, reply('Done.')])
      const { execution, provider } = server

      yield* execution.submit({ id, ...request })

      yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      yield* execution.submit({ id, ...correction })

      const history = yield* runsEnded(server, id, 1)
      const [first, second] = tagged(history, 'InputAccepted')

      expect(tagged(history, 'RunCancelled')).toEqual([])
      expect(second?.runId).toBe(first?.runId)

      expect(resultOf(provider.requestAt(5), 'finish')?.outcome).toMatchObject({
        _tag: 'Completed',
      })
    }),
  ))

type Team = Effect.Success<typeof reservedBoard>

type Member = Pick<Team, 'board' | 'store'> & {
  readonly thread: ThreadId
  readonly live: Team['asSource']
}

const originOf = ({ board, store, source, asSource }: Team): Member => ({
  board,
  store,
  thread: source,
  live: asSource,
})

const call = (threadId: ThreadId, runId: RunId, name: string) => ({
  threadId,
  runId,
  toolCallId: ToolCallId.make(name),
})

const claim = Effect.fnUntraced(function* ({ board, live, thread }: Member, runId: RunId) {
  yield* live(board.planning(call(thread, runId, 'create'), { revision: 2, action: create }))

  yield* live(
    board.planning(call(thread, runId, 'claim'), { revision: 3, action: { _tag: 'Claim' } }, true),
  )
})

const settle = ({ board, live, thread }: Member, runId: RunId) =>
  live(
    Effect.gen(function* () {
      const snapshot = yield* board.planning(call(thread, runId, 'read'))

      if (!('tasks' in snapshot)) {
        return yield* Effect.die('Missing snapshot')
      }

      const [task] = snapshot.tasks

      if (task?.state._tag !== 'Claimed') {
        return yield* Effect.die('The task lost its owner: ' + task?.state._tag)
      }

      return yield* board.planning(
        call(thread, runId, 'finish'),
        {
          revision: snapshot.revision,
          action: { ...result, task: task.id, attempt: task.state.attempt },
        },
        true,
      )
    }),
  ).pipe(Effect.match({ onFailure: ({ reason }) => reason, onSuccess: () => 'Completed' }))

const reported = Effect.fnUntraced(function* ({ store, thread }: Member, id: number, woken: RunId) {
  const { batch, inputId } = completionBatch({
    id: thread,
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
    waits: yield* store.backgroundWaits(thread),
    events: yield* store.read(thread),
    resumable: true,
    continues: true,
  })

  yield* store.appendBatch(thread, [
    ...batch,
    { _tag: 'InputAccepted', inputId: yield* Effect.fromNullishOr(inputId), runId: woken },
  ])
})

const planning = RunId.make('planning')
const woken = RunId.make('woken')

test('a background command wakes the agent with the Board only when the run that started it had it', () =>
  timed(
    Effect.gen(function* () {
      const origin = originOf(yield* reservedBoard)
      const { store, thread, board, live } = origin

      yield* claim(origin, planning)

      yield* store.appendBatch(thread, [startedTests(planning, 7), ended(planning)])

      yield* reported(origin, 7, woken)

      expect(yield* settle(origin, woken)).toBe('Completed')

      const unrelated = RunId.make('unrelated')
      const later = RunId.make('later')

      yield* store.appendBatch(thread, [
        ended(woken),
        ...fromPeer(InputId.make('favor'), unrelated),
        startedTests(unrelated, 8),
        ended(unrelated),
      ])

      yield* reported(origin, 8, later)

      expect(yield* Effect.flip(live(board.planning(call(thread, later, 'borrow'))))).toMatchObject(
        {
          reason: 'Denied',
        },
      )
    }),
  ))

test('the answer of another thread wakes the agent with the Board of the run that asked', () =>
  timed(
    Effect.gen(function* () {
      const origin = originOf(yield* reservedBoard)
      const { store, thread } = origin
      const helper = ThreadId.make('helper')
      const question = queuedOutcome(helper, 'question', 'The lockfile is stale.')
      const answered: ThreadEventData = { ...question, mayCoordinate: true }

      yield* claim(origin, planning)

      yield* store.appendBatch(thread, [
        sent(planning, helper, 'question'),
        ended(planning),
        answered,
        { _tag: 'InputAccepted', inputId: question.inputId, runId: woken },
      ])

      expect(yield* settle(origin, woken)).toBe('Completed')
    }),
  ))

test('an invited member keeps the Board and its task when the user writes in its own DM', () =>
  timed(
    Effect.gen(function* () {
      const { board, store, asTarget, target, receipt: invitation, accepted } = yield* dispatched
      const member = { board, store, thread: target, live: asTarget }
      const direct = RunId.make('direct')

      yield* store.appendBatch(target, [invitation, accepted])

      yield* claim(member, reviewer)

      yield* store.appendBatch(target, [
        ended(reviewer),
        ...startedInput(InputId.make('dm'), direct, 'Check the lockfile too.'),
      ])

      expect(yield* settle(member, direct)).toBe('Completed')
    }),
  ))
