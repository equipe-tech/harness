import { expect, test } from 'bun:test'

import { recordRunCancellation } from '@harness/agent-loop/run-cancellation'
import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Schema, Stream } from 'effect'

import { answer, approved, ask, proposal, repeat } from './board-consent.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import {
  completed,
  conversation,
  names,
  requestServer,
  runsEnded,
} from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

type Room = Effect.Success<typeof deliveryRoom>

const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))
const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))

const create = (title: string, revision: number) =>
  turn('plan_board', title, {
    revision,
    action: { _tag: 'Create', title, expected: 'Evidence', needs: [] },
  })

const claim = (revision: number) =>
  turn('work_board', 'claim', { revision, action: { _tag: 'Claim' } })

const invite = (room: Room, revision: number) =>
  turn('invite_peer', 'reviewer', { revision, member: room.target })

const held = ({ sql, target }: Room) => sql`
  SELECT w.state, json_extract(t.body,'$.state._tag') AS task
  FROM board_waits w JOIN board_tasks t ON t.owner=w.thread_id AND t.objective=w.objective
    AND json_extract(t.body,'$.state.attempt')=w.attempt
    AND json_extract(t.body,'$.state.run')=w.run_id
  WHERE w.thread_id=${target} AND w.tool_call_id='listen'
`

const park = Effect.fnUntraced(function* (
  room: Room,
  planner: ReadonlyArray<Turn>,
  peer: ReadonlyArray<Turn>,
) {
  const { database, directory, source, target } = room

  const provider = conversation(
    new Map([
      [source, [proposal, repeat, ...planner]],
      [target, peer],
    ]),
  )

  const server = yield* requestServer(
    database,
    directory,
    provider,
    undefined,
    undefined,
    undefined,
    {
      teamPlanning: true,
    },
  )

  const { execution, store } = server
  const { pending } = yield* ask({ ...server, provider }, room)

  yield* execution.submit(answer(source, pending, approved))

  const events = yield* pollUntil(
    store.read(target),
    (history) => tagged(history, 'InputAccepted').length > 0 && !execution.agentBusy(target),
  )

  const wait = yield* Effect.fromNullishOr(tagged(events, 'ToolCallStarted').at(-1))
  const peerTurns = () => provider.requests.filter((request) => request.threadId === target)

  expect(wait).toMatchObject({ toolCallId: 'listen', boardWait: expect.any(Object) })

  expect(events.at(-1)).toMatchObject({
    _tag: 'ResponseEnded',
    runId: wait.runId,
    decision: 'Continue',
  })

  expect(yield* held(room)).toEqual([{ state: 'Waiting', task: 'Claimed' }])

  return { ...server, peerTurns, before: peerTurns(), wait, sourceRun: pending.runId }
})

type Parked = Effect.Success<ReturnType<typeof park>>

const waitingForHelp = (room: Room, last: Turn = reply('Assigned.')) =>
  park(
    room,
    [create('Review', 1), invite(room, 2), last],
    [claim(3), turn('wait_board', 'listen', { until: 'Help' })],
  )

const retired = Effect.fnUntraced(function* (room: Room) {
  expect(yield* held(room)).toEqual([{ state: 'Cancelled', task: 'Suspended' }])
  expect(yield* room.sql`SELECT * FROM room_wakes`).toEqual([])
  expect(yield* room.sql`SELECT * FROM board_signals WHERE state='Pending'`).toEqual([])
})

const cancellation = (
  events: ReadonlyArray<ThreadEvent>,
  { runId, toolCallId }: Parked['wait'],
) => {
  const closed = events.filter(
    (event) =>
      event._tag === 'RunCancelled' ||
      (event._tag === 'ToolCallFinished' && event.toolCallId === toolCallId),
  )

  expect(closed).toMatchObject([
    { _tag: 'ToolCallFinished', runId, outcome: { _tag: 'Cancelled' } },
    { _tag: 'RunCancelled', runId },
  ])
}

const closedWithoutWake = Effect.fnUntraced(function* (
  room: Room,
  { execution, store, wait, before, peerTurns }: Parked,
) {
  yield* retired(room)

  const events = yield* pollUntil(
    store.read(room.target),
    (history) =>
      history.some(({ _tag }) => _tag === 'RunCancelled' || _tag === 'RunEnded') &&
      !execution.agentBusy(room.target),
  )

  cancellation(events, wait)

  expect(tagged(events, 'InputAccepted')).toHaveLength(1)
  expect(peerTurns()).toEqual(before)
})

const savedWait = (room: Room) =>
  Effect.gen(function* () {
    const server = yield* waitingForHelp(room)

    yield* runsEnded(server, room.source, 1)

    return server.wait
  }).pipe(Effect.scoped)

const dm = (inputId: InputId, text: string) =>
  ({
    _tag: 'InputQueued',
    inputId,
    delivery: 'Interrupt',
    text,
    attachments: [],
    mentions: [],
  }) as const

test.each(['queued', 'cancelled', 'withdrawn before cancellation', 'withdrawn after cancellation'])(
  'a private DM at the %s boundary retires the invitation and runs once without Board authority',
  (stage) =>
    run(
      Effect.gen(function* () {
        const room = yield* deliveryRoom
        const { source, target, database, directory, store } = room

        const wait = yield* savedWait(room)
        const earlier = InputId.make('earlier')
        const inputId = InputId.make('private')
        const withdraw = store.append(target, { _tag: 'InputWithdrawn', inputId: earlier })

        if (stage.startsWith('withdrawn')) {
          yield* store.append(target, dm(earlier, 'Withdraw me.'))
        }

        yield* store.append(target, dm(inputId, 'Switch to the private audit.'))

        yield* retired(room)

        expect(tagged(yield* store.read(target), 'RunCancelled')).toEqual([])

        if (stage === 'withdrawn before cancellation') {
          yield* withdraw
        }

        if (stage !== 'queued') {
          yield* recordRunCancellation(store, target, wait.runId, yield* store.read(target))
        }

        if (stage === 'withdrawn after cancellation') {
          yield* withdraw
        }

        expect(yield* room.sql`SELECT settled,takeover FROM board_waits`.values).toEqual([
          [0, inputId],
        ])

        const server = yield* planningServer({ database, directory, id: target }, [
          reply('Private audit.'),
        ])

        const history = yield* runsEnded(server, target, 1)

        cancellation(history, wait)

        expect(yield* room.sql`SELECT settled FROM board_waits`.values).toEqual([[1]])

        const request = server.provider.requestAt(0)

        expect(server.provider.requests).toHaveLength(1)
        expect(request.threadId).toBe(target)
        expect(request.runId).not.toBe(wait.runId)
        expect(names(request)).not.toContain('work_board')

        expect(request.messages).toContainEqual(
          expect.objectContaining({ _tag: 'UserMessage', text: 'Switch to the private audit.' }),
        )

        expect(tagged(history, 'InputAccepted')).toMatchObject([
          { runId: wait.runId },
          { runId: request.runId, inputId },
        ])

        const planner = JSON.stringify(yield* server.store.read(source))

        expect(planner).not.toContain('Switch to the private audit.')
        expect(planner).not.toContain('Private audit.')
      }),
    ),
)

test.each(['busy', 'idle'])(
  'stopping the %s issuing run suspends the invited claim and closes the parked peer',
  (stage) =>
    run(
      Effect.gen(function* () {
        const room = yield* deliveryRoom

        const server = yield* waitingForHelp(
          room,
          stage === 'idle'
            ? turn('wait_board', 'origin-wait', { until: 'Help' })
            : () => Stream.never,
        )

        if (stage === 'idle') {
          yield* pollUntil(
            server.store.read(room.source),
            (history) =>
              tagged(history, 'ToolCallStarted').at(-1)?.toolCallId === 'origin-wait' &&
              !server.execution.agentBusy(room.source),
          )
        }

        const { execution, store, sourceRun } = server

        expect(tagged(yield* store.read(room.source), 'RunEnded')).toEqual([])

        yield* execution.cancel(room.source, sourceRun)

        expect(tagged(yield* store.read(room.source), 'RunCancelled')).toMatchObject([
          { runId: sourceRun },
        ])

        yield* closedWithoutWake(room, server)
      }),
    ),
)

test('a coordination disable suspends an unsignalled claim even if re-enabled before dispatch', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const server = yield* waitingForHelp(room)

      yield* runsEnded(server, room.source, 1)

      yield* room.allow(false)

      yield* room.allow(true)

      yield* server.rooms.refresh

      yield* closedWithoutWake(room, server)
    }),
  ))

test('a member leaving the group retires the parked peer run even without a pending signal', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const server = yield* waitingForHelp(room)

      yield* runsEnded(server, room.source, 1)

      yield* room.policy.group({ action: 'remove', project: room.project, threads: [room.target] })

      yield* server.rooms.refresh

      yield* closedWithoutWake(room, server)
    }),
  ))

const waitForBuild: Turn = (request) => {
  const [build] = snapshot(completed(request, 'read')).tasks

  return turn('wait_board', 'listen', { until: 'Ready', task: build?.id ?? '' })(request)
}

const finishBuild: Turn = (request) => {
  const { task, attempt } = receipt(completed(request, 'claim'))

  return turn('work_board', 'finish', {
    revision: 6,
    action: {
      _tag: 'Complete',
      task: task ?? '',
      attempt: attempt ?? '',
      result: 'Built',
      evidence: 'Build passed',
    },
  })(request)
}

test('finishing the requested task retires its impossible Ready wait without waking the claimant', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const finish = yield* Deferred.make<void>()

      const complete: Turn = (request) =>
        Stream.unwrap(Effect.as(Deferred.await(finish), finishBuild(request)))

      const server = yield* park(
        room,
        [
          create('Build', 1),
          claim(2),
          create('Review', 3),
          invite(room, 4),
          complete,
          reply('Done.'),
        ],
        [turn('board', 'read', {}), claim(5), waitForBuild],
      )

      yield* Deferred.succeed(finish, undefined)

      yield* runsEnded(server, room.source, 1)

      expect(
        yield* room.sql`
        SELECT json_extract(body,'$.state._tag') AS state FROM board_tasks
        WHERE id=${server.wait.boardWait?.task ?? ''}
      `,
      ).toEqual([{ state: 'Completed' }])

      yield* closedWithoutWake(room, server)
    }),
  ))

const finishHelp: Turn = (request) => {
  const { task, attempt } = receipt(completed(request, 'claim'))
  const board = snapshot(completed(request, 'help'))

  expect(board.tasks[0]?.state).toMatchObject({
    _tag: 'Blocked',
    reason: 'Missing build inputs',
  })

  return turn('work_board', 'complete', {
    revision: 7,
    action: {
      _tag: 'Complete',
      task: task ?? '',
      attempt: attempt ?? '',
      result: 'Found the missing inputs',
      evidence: 'manifest.csv',
    },
  })(request)
}

test('a peer wakes on Help, reads the blocker and settles exactly the claim it held while parked', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const block = yield* Deferred.make<void>()

      const unblock: Turn = (request) => {
        const { task, attempt } = receipt(completed(request, 'claim'))

        const send = turn('work_board', 'block', {
          revision: 6,
          action: {
            _tag: 'Block',
            task: task ?? '',
            attempt: attempt ?? '',
            reason: 'Missing build inputs',
          },
        })

        return Stream.unwrap(Effect.as(Deferred.await(block), send(request)))
      }

      const server = yield* park(
        room,
        [
          create('Build', 1),
          claim(2),
          create('Search', 3),
          invite(room, 4),
          unblock,
          reply('Blocked.'),
        ],
        [
          claim(5),
          turn('wait_board', 'listen', { until: 'Help' }),
          turn('board', 'help', {}),
          finishHelp,
          reply('Found.'),
        ],
      )

      yield* Deferred.succeed(block, undefined)

      const events = yield* runsEnded(server, room.target, 1)
      const { runId } = server.wait

      expect(tagged(events, 'InputAccepted')).toMatchObject([{ runId }])

      expect(tagged(events, 'ToolCallFinished')).toMatchObject([
        { toolCallId: 'claim' },
        {
          toolCallId: 'listen',
          runId,
          outcome: { _tag: 'Completed', content: expect.stringContaining('"until":"Help"') },
        },
        { toolCallId: 'help', runId, outcome: { _tag: 'Completed' } },
        { toolCallId: 'complete', runId, outcome: { _tag: 'Completed' } },
      ])

      expect(
        yield* room.sql`
    SELECT json_extract(t.body,'$.state._tag') AS state FROM board_tasks t
    JOIN board_waits w ON json_extract(t.body,'$.state.attempt')=w.attempt
    WHERE w.state='Consumed' AND json_extract(t.body,'$.state.run')=w.run_id
 `.values,
      ).toEqual([['Completed']])

      expect(yield* room.sql`SELECT author, thread_id FROM room_wakes`.values).toEqual([
        [room.source, room.target],
      ])

      expect(yield* room.sql`SELECT * FROM room_posts`).toEqual([])
    }),
  ))

test('withdrawing an unaccepted private DM does not excuse cleanup of its parked run', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, database, directory, store, sql } = room
      const wait = yield* savedWait(room)
      const inputId = InputId.make('withdrawn')

      yield* store.appendBatch(target, [
        dm(inputId, 'Withdraw me.'),
        { _tag: 'InputWithdrawn', inputId },
      ])

      expect(yield* sql`SELECT settled FROM board_waits`.values).toEqual([[0]])

      const server = yield* planningServer({ database, directory, id: target }, [])

      const history = yield* pollUntil(
        store.read(target),
        (events) => tagged(events, 'RunCancelled').length > 0,
      )

      cancellation(history, wait)

      expect(yield* sql`SELECT settled FROM board_waits`.values).toEqual([[1]])
      expect(server.provider.requests).toEqual([])
    }),
  ))
