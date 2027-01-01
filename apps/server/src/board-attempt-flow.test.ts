import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, Schema, Stream } from 'effect'

import {
  answer,
  approved,
  ask,
  pendingQuestion,
  proposal,
  repeat,
} from './board-consent.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { completed, conversation, requestServer, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))
const create = { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] }

const dependent: Turn = (request) => {
  const { task } = receipt(completed(request, 'create'))

  return turn('plan_board', 'dependent', {
    revision: 2,
    action: { ...create, title: 'Deploy', needs: [task ?? ''] },
  })(request)
}

const recover =
  (id: string): Turn =>
  (request) => {
    const { revision, tasks } = snapshot(completed(request, 'inspect'))
    const task = tasks[0]

    if (task?.state._tag !== 'Suspended') {
      throw new Error('The peer must have suspended the task')
    }

    return turn('work_board', id, {
      revision,
      action: { _tag: 'Recover', task: task.id, attempt: task.state.attempt },
    })(request)
  }

const finish: Turn = (request) => {
  const { task, attempt } = receipt(completed(request, 'fresh'))

  return turn('work_board', 'complete', {
    revision: 9,
    action: {
      _tag: 'Complete',
      task: task ?? '',
      attempt: attempt ?? '',
      result: 'Built',
      evidence: 'Artifact',
    },
  })(request)
}

const proposed = Effect.fnUntraced(function* (room: Effect.Success<typeof deliveryRoom>) {
  const { database, directory, source, target } = room
  const stopped = yield* Deferred.make<void>()

  const inspect: Turn = (request) =>
    Stream.unwrap(Effect.as(Deferred.await(stopped), turn('board', 'inspect', {})(request)))

  const planner = [
    proposal,
    repeat,
    turn('plan_board', 'create', { revision: 1, action: create }),
    dependent,
    turn('invite_peer', 'dispatch', { revision: 3, member: target }),
    inspect,
    recover('ask'),
    recover('reopen'),
    turn('board', 'released', {}),
    turn('invite_peer', 'again', { revision: 7, member: target }),
    reply('Invited again.'),
  ]

  const peer = [
    turn('work_board', 'first', { revision: 4, action: { _tag: 'Claim' } }),
    reply('Stopping.'),
    turn('work_board', 'fresh', { revision: 8, action: { _tag: 'Claim' } }),
    finish,
    turn('board', 'finished', {}),
    reply('Done.'),
  ]

  const provider = conversation(
    new Map([
      [source, planner],
      [target, peer],
    ]),
  )

  const service = yield* requestServer(
    database,
    directory,
    provider,
    undefined,
    undefined,
    undefined,
    { teamPlanning: true },
  )

  const server = { ...service, provider }
  const { pending } = yield* ask(server, room)

  yield* server.execution.submit(answer(source, pending, approved))

  const dispatched = yield* pollUntil(server.store.read(source), (events) =>
    events.some(
      (event) =>
        event._tag === 'ThreadRequestClosed' ||
        event._tag === 'RunEnded' ||
        event._tag === 'RunPaused' ||
        (event._tag === 'ToolCallFinished' && event.outcome._tag === 'Failed'),
    ),
  )

  expect(tagged(dispatched, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])

  const first = yield* runsEnded(server, target, 1)

  yield* Deferred.succeed(stopped, undefined)

  const sent = yield* pollUntil(
    server.store.read(source),
    (events) =>
      !server.execution.agentBusy(source) &&
      (tagged(events, 'QuestionAsked').length === 2 || tagged(events, 'RunEnded').length > 0),
  )

  const question = yield* pendingQuestion(room, server)
  const choice = { _tag: 'Answered', answers: [{ choices: ['Reopen this task'] }] } as const
  const submission = { ...answer(source, question, choice), inputId: InputId.make('release') }

  return { server, submission, first, sent }
})

test('work_board requires a targeted user choice and the same peer can finish in a fresh run', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { database, source, target } = room

      yield* Effect.gen(function* () {
        const { server, submission, first, sent } = yield* proposed(room)
        const { provider, execution } = server
        const old = yield* Effect.fromNullishOr(tagged(first, 'InputAccepted')[0])

        const peer = yield* Effect.fromNullishOr(
          provider.requests.filter((request) => request.threadId === target).at(-1),
        )

        const original = receipt(completed(peer, 'first'))
        const task = yield* Effect.fromNullishOr(original.task)
        const attempt = yield* Effect.fromNullishOr(original.attempt)
        const { objective } = original
        const asked = tagged(sent, 'QuestionAsked')[1]

        expect(
          JSON.stringify(peer.tools.find(({ name }) => name === 'work_board')?.inputSchema),
        ).not.toContain('"Recover"')

        expect(asked?.team?.recovery).toEqual({
          objective,
          task,
          attempt,
          member: target,
          run: old.runId,
          revision: 6,
          title: 'Build',
          expected: 'Artifact',
        })

        expect(
          yield* room.sql`SELECT owner, json_extract(body,'$.state._tag') FROM board_tasks ORDER BY position`
            .values,
        ).toEqual([
          [target, 'Suspended'],
          [null, 'Open'],
        ])

        yield* execution.submit(submission)

        const history = yield* runsEnded(server, source, 1)

        const planner = yield* Effect.fromNullishOr(
          provider.requests.filter((request) => request.threadId === source).at(-1),
        )

        expect(
          JSON.stringify(planner.tools.find(({ name }) => name === 'work_board')?.inputSchema),
        ).toContain('"Recover"')

        expect(tagged(history, 'QuestionAnswered').at(-1)).toMatchObject({
          inputId: 'release',
          teamQuestionSequence: asked?.sequence,
          runId: asked?.runId,
        })

        expect(receipt(completed(planner, 'reopen'))).toEqual({ objective, revision: 7, task })

        expect(snapshot(completed(planner, 'released'))).toMatchObject({
          revision: 7,
          ready: [task],
        })

        const events = yield* runsEnded(server, target, 2)

        const final = yield* Effect.fromNullishOr(
          provider.requests.filter((request) => request.threadId === target).at(-1),
        )

        const fresh = receipt(completed(final, 'fresh'))
        const done = snapshot(completed(final, 'finished'))

        expect(fresh.task).toBe(task)
        expect(fresh.attempt).not.toBe(attempt)

        expect(done).toMatchObject({
          revision: 10,
          ready: [done.tasks[1]?.id],
          tasks: [
            {
              id: task,
              state: {
                _tag: 'Completed',
                member: target,
                run: tagged(events, 'InputAccepted')[1]?.runId,
                attempt: fresh.attempt,
                result: 'Built',
              },
            },
            { needs: [task], state: { _tag: 'Open' } },
          ],
        })
      }).pipe(Effect.provide(residentDatabaseWorkers(database)))
    }),
  ))

test('a changed attempt keeps the recovery question open and records no approval', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { server, submission } = yield* proposed(room)

      yield* room.sql`UPDATE board_tasks SET body = json_set(body, '$.state.attempt', 'replacement') WHERE owner IS NOT NULL`

      expect(yield* Effect.flip(server.execution.submit(submission))).toMatchObject({
        reason: 'TeamProposalChanged',
      })

      const history = yield* server.store.read(room.source)

      expect(tagged(history, 'QuestionAnswered')).toHaveLength(1)

      expect((yield* pendingQuestion(room, server)).toolCallId).toEqual(
        submission.answer.toolCallId,
      )
    }),
  ))
