import { expect, test } from 'bun:test'

import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Schema, Stream } from 'effect'

import { answer, approved, ask, proposal, repeat } from './board-consent.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { completed, conversation, requestServer, runsEnded } from './thread-requests.fixture.ts'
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
  const events = yield* pollUntil(
    store.read(room.target),
    (history) =>
      history.some(({ _tag }) => _tag === 'RunCancelled' || _tag === 'RunEnded') &&
      !execution.agentBusy(room.target),
  )

  yield* retired(room)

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

test.each(['busy', 'idle'])(
  'stopping the %s agent that invited a peer stops only that agent, and its task wakes the peer',
  (stage) =>
    run(
      Effect.gen(function* () {
        const room = yield* deliveryRoom

        const server = yield* park(
          room,
          [
            create('Build', 1),
            claim(2),
            create('Review', 3),
            invite(room, 4),
            stage === 'idle'
              ? turn('wait_board', 'origin-wait', { until: 'Help' })
              : () => Stream.never,
          ],
          [
            claim(5),
            turn('wait_board', 'listen', { until: 'Help' }),
            turn('board', 'read', {}),
            reply('I see that it stopped.'),
          ],
        )

        const { execution, store, sourceRun, wait } = server

        if (stage === 'idle') {
          yield* pollUntil(
            store.read(room.source),
            (history) =>
              tagged(history, 'ToolCallStarted').at(-1)?.toolCallId === 'origin-wait' &&
              !execution.agentBusy(room.source),
          )
        }

        expect(tagged(yield* store.read(room.source), 'RunEnded')).toEqual([])

        yield* execution.cancel(room.source, sourceRun)

        const events = yield* runsEnded(server, room.target, 1)

        expect(tagged(events, 'RunCancelled')).toEqual([])
        expect(tagged(events, 'InputAccepted')).toHaveLength(1)
        expect(yield* held(room)).toEqual([{ state: 'Consumed', task: 'Claimed' }])

        const last = yield* Effect.fromNullishOr(server.peerTurns().at(-1))

        expect(last.runId).toBe(wait.runId)
        expect(completed(last, 'listen')).toContain('"cause":"Stop"')

        expect(snapshot(completed(last, 'read')).tasks).toMatchObject([
          { title: 'Build', state: { _tag: 'Suspended', member: room.source } },
          { title: 'Review', state: { _tag: 'Claimed', member: room.target } },
        ])

        const stopped = yield* store.read(room.source)

        expect(tagged(stopped, 'RunCancelled')).toMatchObject([{ runId: sourceRun }])
        expect(tagged(stopped, 'InputAccepted')).toHaveLength(1)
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

test('finishing the requested task wakes its Ready listener once with the completion as the cause', () =>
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
        [turn('board', 'read', {}), claim(5), waitForBuild, reply('The build is ready.')],
      )

      yield* Deferred.succeed(finish, undefined)

      const events = yield* runsEnded(server, room.target, 1)
      const { runId, boardWait } = server.wait

      expect(tagged(events, 'ToolCallFinished').at(-1)).toMatchObject({
        toolCallId: 'listen',
        runId,
        outcome: { _tag: 'Completed', content: expect.stringContaining('"cause":"Complete"') },
      })

      expect(tagged(events, 'InputAccepted')).toHaveLength(1)
      expect(server.peerTurns()).toHaveLength(server.before.length + 1)
      expect(yield* held(room)).toEqual([{ state: 'Consumed', task: 'Claimed' }])

      expect(
        yield* room.sql`SELECT kind FROM board_signals WHERE task=${boardWait?.task ?? ''}`.values,
      ).toEqual([['Complete']])

      expect(yield* room.sql`SELECT author, thread_id FROM room_wakes`.values).toEqual([
        [room.source, room.target],
      ])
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

const blockBuild =
  (revision: number): Turn =>
  (request) => {
    const { task, attempt } = receipt(completed(request, 'claim'))

    return turn('work_board', 'block', {
      revision,
      action: {
        _tag: 'Block',
        task: task ?? '',
        attempt: attempt ?? '',
        reason: 'Missing build inputs',
      },
    })(request)
  }

test('a peer wakes on Help, reads the blocker and settles exactly the claim it held while parked', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const block = yield* Deferred.make<void>()

      const unblock: Turn = (request) =>
        Stream.unwrap(Effect.as(Deferred.await(block), blockBuild(6)(request)))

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
    JOIN board_waits w ON json_extract(t.body,'$.state.run')=w.run_id
    WHERE w.state='Consumed'
 `.values,
      ).toEqual([['Completed']])

      expect(yield* room.sql`SELECT author, thread_id FROM room_wakes`.values).toEqual([
        [room.source, room.target],
      ])

      expect(yield* room.sql`SELECT * FROM room_posts`).toEqual([])
    }),
  ))

test('a Help listener wakes once when the run of another owner ends without its task', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const stop = yield* Deferred.make<void>()

      const leave: Turn = () => Stream.unwrap(Effect.as(Deferred.await(stop), reply('Later.')()))

      const server = yield* park(
        room,
        [create('Build', 1), claim(2), create('Search', 3), invite(room, 4), leave],
        [claim(5), turn('wait_board', 'listen', { until: 'Help' }), reply('The owner left.')],
      )

      yield* Deferred.succeed(stop, undefined)

      const events = yield* runsEnded(server, room.target, 1)

      expect(tagged(events, 'InputAccepted')).toHaveLength(1)
      expect(server.peerTurns()).toHaveLength(server.before.length + 1)

      expect(tagged(events, 'ToolCallFinished').at(-1)).toMatchObject({
        toolCallId: 'listen',
        runId: server.wait.runId,
        outcome: { _tag: 'Completed', content: expect.stringContaining('"cause":"Stop"') },
      })

      expect(yield* room.sql`SELECT author, thread_id FROM room_wakes`.values).toEqual([
        [room.source, room.target],
      ])
    }),
  ))

test('a DM withdrawn before its acceptance leaves the parked wait ready for the next signal', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { source, target, database, directory, store } = room
      const { runId, toolCallId } = yield* savedWait(room)
      const inputId = InputId.make('withdrawn')

      yield* store.appendBatch(target, [
        dm(inputId, 'Withdraw me.'),
        { _tag: 'InputWithdrawn', inputId },
      ])

      expect(yield* held(room)).toEqual([{ state: 'Waiting', task: 'Claimed' }])

      const provider = conversation(
        new Map([
          [source, [create('Build', 4), claim(5), blockBuild(6), reply('Blocked.')]],
          [target, [reply('I can help.')]],
        ]),
      )

      const server = yield* requestServer(
        database,
        directory,
        provider,
        undefined,
        undefined,
        undefined,
        { teamPlanning: true },
      )

      yield* server.execution.submit({
        id: source,
        inputId: InputId.make('build'),
        text: 'Build it.',
      })

      const history = yield* runsEnded(server, target, 1)
      const requests = provider.requests.filter((request) => request.threadId === target)

      expect(requests.map((request) => request.runId)).toEqual([runId])
      expect(JSON.stringify(requests[0]?.messages)).not.toContain('Withdraw me.')
      expect(tagged(history, 'InputAccepted')).toMatchObject([{ runId }])

      expect(tagged(history, 'ToolCallFinished').at(-1)).toMatchObject({
        runId,
        toolCallId,
        outcome: { _tag: 'Completed', content: expect.stringContaining('"cause":"Block"') },
      })
    }),
  ))
