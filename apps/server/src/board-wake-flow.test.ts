import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { coordinationScope } from '@harness/agent-loop/run-authority'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Clock, Deferred, Effect, Layer, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import { answer, approved, ask, proposal, repeat } from './board-consent.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { invitationAccess, invitationRun } from './invitation-run.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { makeTeamBoard } from './team-board.ts'
import {
  completed,
  conversation,
  names,
  requestServer,
  runsEnded,
} from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

type Room = Effect.Success<typeof deliveryRoom>

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))

const create = turn('plan_board', 'create', {
  revision: 2,
  action: { _tag: 'Create', title: 'Check imports', expected: 'Report', needs: [] },
})

const invite = (room: Room) =>
  turn('invite_peer', 'invite-reviewer', { revision: 1, member: room.target })

const wait = turn('wait_board', 'listen', { until: 'Ready' })

const review = [
  turn('board', 'read', {}),
  turn('work_board', 'claim', { revision: 3, action: { _tag: 'Claim' } }),
  ((request) => {
    const { task, attempt } = receipt(completed(request, 'claim'))

    return turn('work_board', 'finish', {
      revision: 4,
      action: {
        _tag: 'Complete',
        task: task ?? '',
        attempt: attempt ?? '',
        result: 'Reviewed',
        evidence: 'Import passed',
      },
    })(request)
  }) satisfies Turn,
  reply('Private review.'),
]

const connect = Effect.fnUntraced(function* (
  room: Room,
  planner: ReadonlyArray<Turn>,
  peer: ReadonlyArray<Turn>,
) {
  const provider = conversation(
    new Map([
      [room.source, planner],
      [room.target, peer],
    ]),
  )

  const server = yield* requestServer(
    room.database,
    room.directory,
    provider,
    undefined,
    undefined,
    undefined,
    { teamPlanning: true },
  )

  return { ...server, provider }
})

const beforeWork = Effect.fnUntraced(function* (room: Room, full = false) {
  const { source, target, sql } = room
  const proceed = yield* Deferred.make<void>()

  const gated: Turn = (request) =>
    Stream.unwrap(Effect.as(Deferred.await(proceed), create(request)))

  const server = yield* connect(
    room,
    [proposal, repeat, invite(room), gated, reply('Planned.')],
    [wait, ...review],
  )

  const { execution, store } = server
  const { pending } = yield* ask(server, room)

  yield* execution.submit(answer(source, pending, approved))

  const events = yield* pollUntil(
    store.read(target),
    (history) => tagged(history, 'InputAccepted').length > 0 && !execution.agentBusy(target),
  )

  expect(tagged(events, 'RunEnded')).toEqual([])

  expect(tagged(events, 'ToolCallStarted')).toMatchObject([
    { toolCallId: 'listen', boardWait: { until: 'Ready' } },
  ])

  expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Waiting']])
  expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toEqual([])
  expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[2]])

  if (full) {
    const now = yield* Clock.currentTimeMillis

    yield* sql`
   WITH RECURSIVE previous(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM previous WHERE id<32)
   INSERT INTO room_wakes(thread_id,id,room,author,sequence,woken_at)
     SELECT ${source},id,${room.room},${target},id,${now} FROM previous
 `
  }

  yield* Deferred.succeed(proceed, undefined)

  yield* runsEnded(server, source, 1)

  return server
})

const delivered = Effect.fnUntraced(function* (
  room: Room,
  server: Effect.Success<ReturnType<typeof connect>>,
) {
  const { source, target, sql } = room
  const { provider, store } = server
  const events = yield* runsEnded(server, target, 1)

  const sent = yield* pollUntil(
    store.read(source),
    (history) => tagged(history, 'ThreadRequestClosed').length === 1,
  )

  const { runId: run } = yield* Effect.fromNullishOr(tagged(events, 'InputAccepted')[0])
  const requests = provider.requests.filter((request) => request.threadId === target)
  const last = yield* Effect.fromNullishOr(requests.at(-1))

  expect(last.runId).toBe(run)
  expect(names(last)).not.toContain('invite_peer')
  expect(names(last)).not.toContain('start_thread')
  expect(names(last)).not.toContain('message_thread')
  expect(coordinationScope(events, run)).toBe('Notices')

  expect(snapshot(completed(last, 'read'))).toMatchObject({
    revision: 3,
    tasks: [{ state: { _tag: 'Open' } }],
  })

  expect(receipt(completed(last, 'claim'))).toMatchObject({ revision: 4 })
  expect(receipt(completed(last, 'finish'))).toMatchObject({ revision: 5 })

  expect(tagged(events, 'ToolCallFinished').map((e) => String(e.toolCallId))).toEqual([
    'listen',
    'read',
    'claim',
    'finish',
  ])

  expect(tagged(events, 'InputQueued')).toHaveLength(1)
  expect(tagged(events, 'InputAccepted')).toHaveLength(1)

  expect(tagged(sent, 'ThreadRequestClosed')).toMatchObject([
    { status: 'completed', targetRun: run },
  ])

  expect(JSON.stringify(sent)).not.toContain('Private review.')
  expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Consumed']])

  expect(yield* sql`SELECT thread_id,author FROM room_wakes WHERE counted=1`.values).toEqual([
    [target, source],
  ])

  expect(yield* sql`SELECT * FROM room_unread`).toEqual([])
  expect(yield* sql`SELECT * FROM room_posts`).toEqual([])
})

test('an invited peer accepts one automatic Ready signal in its own Notices run before taking work', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom

      yield* Effect.flatMap(beforeWork(room), (server) => delivered(room, server)).pipe(
        Effect.provide(residentDatabaseWorkers(room.database)),
        Effect.scoped,
      )
    }),
  ))

test('a paused signal restarts under the same invitation and only a real budget reset admits it', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { sql, database, target } = room

      yield* sql`INSERT INTO room_budgets(room,preset,deadline) VALUES (${room.room},'autonomous',0)`

      yield* beforeWork(room).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)

      expect(yield* sql`SELECT state FROM board_signals`.values).toEqual([['Pending']])
      expect(yield* sql`SELECT * FROM room_wakes`).toEqual([])

      const server = yield* connect(room, [], review)

      expect(tagged(yield* server.store.read(target), 'RunEnded')).toEqual([])

      yield* server.rooms.change({
        project: room.project,
        group: room.group,
        action: { _tag: 'SetBudget', room: room.room, budget: { preset: 'interactive' } },
      })

      yield* delivered(room, server)
    }),
  ))

const pendingWake = Effect.fnUntraced(function* (room: Room) {
  const { target, sql } = room

  yield* sql`INSERT INTO room_budgets(room,preset,deadline) VALUES (${room.room},'autonomous',0)`

  const { runId, toolCallId } = yield* Effect.gen(function* () {
    const server = yield* beforeWork(room)

    return yield* Effect.fromNullishOr(
      tagged(yield* server.store.read(target), 'ToolCallStarted').at(-1),
    )
  }).pipe(Effect.scoped)

  expect(yield* sql`SELECT state,kind FROM board_signals`.values).toEqual([['Pending', 'Ready']])

  yield* sql`DELETE FROM room_budgets WHERE room=${room.room}`

  return { threadId: target, runId, toolCallId }
})

const charged = Effect.fnUntraced(function* (room: Room) {
  const { target, sql, database } = room
  const identity = yield* pendingWake(room)

  yield* Effect.gen(function* () {
    const authority = yield* makeThreadAuthority
    const board = yield* makeTeamBoard(database, authority)
    const wake = board.resumeBoard(identity)

    expect(yield* authority.withOwnership(target, (owner) => owner.trackRun(wake))).toBe(true)
  }).pipe(Effect.scoped)

  expect(yield* sql`SELECT state,settled FROM board_waits`.values).toEqual([['Consumed', 0]])

  return identity
})

test('a failed Board result write preserves the pending wake and its budget for one retry', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store, sql, database } = room
      const identity = yield* pendingWake(room)
      const authority = yield* makeThreadAuthority
      const board = yield* makeTeamBoard(database, authority)

      const resume = authority.withOwnership(target, (owner) =>
        owner.trackRun(board.resumeBoard(identity)),
      )

      const debits = sql`SELECT thread_id,counted FROM room_wakes WHERE cause='Board'`.values

      yield* sql`
        CREATE TEMP TRIGGER reject_board_result BEFORE INSERT ON main.thread_events
        WHEN json_extract(NEW.payload,'$._tag')='ToolCallFinished' AND EXISTS (
          SELECT 1 FROM board_waits w JOIN room_wakes r ON r.thread_id=w.thread_id AND r.id=-w.sequence
          WHERE w.thread_id=NEW.thread_id AND w.run_id=json_extract(NEW.payload,'$.runId')
            AND w.tool_call_id=json_extract(NEW.payload,'$.toolCallId') AND w.state='Consumed'
        )
        BEGIN SELECT RAISE(ABORT, 'Rejected Board result'); END
      `

      expect(yield* Effect.flip(resume)).toMatchObject({ reason: 'Unavailable' })
      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Waiting']])
      expect(yield* sql`SELECT state FROM board_signals`.values).toEqual([['Pending']])
      expect(yield* debits).toEqual([])
      expect(tagged(yield* store.read(target), 'ToolCallFinished')).toEqual([])

      yield* sql`DROP TRIGGER reject_board_result`

      expect(yield* resume).toBe(true)
      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Consumed']])
      expect(yield* sql`SELECT state FROM board_signals`.values).toEqual([['Consumed']])
      expect(yield* debits).toEqual([[target, 1]])

      expect(tagged(yield* store.read(target), 'ToolCallFinished')).toMatchObject([
        { runId: identity.runId, toolCallId: identity.toolCallId, outcome: { _tag: 'Completed' } },
      ])
    }),
  ))

test('crash after charge and before the provider replays the accepted result without another debit', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { sql } = room

      yield* charged(room)

      const server = yield* connect(room, [], review)

      yield* delivered(room, server)

      expect(yield* sql`SELECT state,settled FROM board_waits`.values).toEqual([['Consumed', 1]])
    }),
  ))

test('a direct Room watch refund alone releases the last slot to the waiting Board peer', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { sql, target, source } = room

      const server = yield* beforeWork(room, true)

      const { runId } = yield* Effect.fromNullishOr(
        tagged(yield* server.store.read(source), 'InputAccepted')[0],
      )

      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Waiting']])

      yield* savedWatches(sql).save({
        threadId: source,
        runId,
        id: 31,
        name: 'Room',
        watch: {
          startedAt: 0,
          deadline: 100,
          target: { kind: 'room', room: room.room, until: 'post' },
        },
      })

      expect(yield* sql`SELECT count(*) FROM room_wakes WHERE counted=1`.values).toEqual([[32]])
      expect(yield* sql`SELECT state FROM board_signals`.values).toEqual([['Pending']])

      const watches = yield* Effect.fromNullishOr(server.execution.watches)

      expect(yield* watches.cancel(source, 31)).toBe(true)

      const events = yield* runsEnded(server, target, 1)

      expect(tagged(events, 'ToolCallFinished')).toMatchObject([
        { toolCallId: 'listen', outcome: { _tag: 'Completed' } },
        { toolCallId: 'read' },
        { toolCallId: 'claim' },
        { toolCallId: 'finish' },
      ])

      expect(yield* sql`SELECT count(*) FROM room_wakes WHERE counted=1`.values).toEqual([[32]])
    }),
  ))

test('an unavailable admission reader is retried without treating a later revocation as transient', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, sql } = room
      const server = yield* beforeWork(room, true)
      const events = yield* server.store.read(target)
      const { runId } = yield* Effect.fromNullishOr(tagged(events, 'InputAccepted')[0])
      const invitation = yield* Effect.fromNullishOr(invitationRun(events, runId))
      let reads = 0

      const access = invitationAccess(
        Layer.effect(
          SqlClient.SqlClient,
          Effect.suspend(() => {
            reads += 1

            return reads < 3
              ? Effect.as(sql`SELECT 1 FROM absent_admission_reader`, sql)
              : Effect.succeed(sql)
          }),
        ),
      )

      expect(yield* access(target, invitation)).toBe(true)
      expect(reads).toBe(3)
      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Waiting']])

      yield* room.allow(false)

      expect(yield* access(target, invitation)).toBe(false)
      expect(reads).toBe(4)
      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Cancelled']])
    }),
  ))

test('a private DM queued after charge preempts the unread result even with planning off', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { target, store, sql, database, directory } = room
      const { runId, toolCallId } = yield* charged(room)
      const inputId = InputId.make('takeover')

      yield* store.append(target, {
        _tag: 'InputQueued',
        inputId,
        delivery: 'FollowUp',
        text: 'Private next task.',
        attachments: [],
        mentions: [],
      })

      expect(yield* sql`SELECT state,settled FROM board_waits`.values).toEqual([['Cancelled', 0]])

      const server = yield* planningServer(
        { database, directory, id: target },
        [reply('Starting fresh.')],
        false,
      )

      const history = yield* runsEnded(server, target, 1)

      expect(tagged(history, 'RunCancelled')).toMatchObject([{ runId }])

      expect(tagged(history, 'ToolCallFinished')).toMatchObject([
        { runId, toolCallId, outcome: { _tag: 'Completed' } },
      ])

      expect(tagged(history, 'InputAccepted')).toMatchObject([{ runId }, { inputId }])
      expect(yield* sql`SELECT settled FROM board_waits`.values).toEqual([[1]])
      expect(server.provider.requests).toHaveLength(1)
      expect(server.provider.requestAt(0).runId).not.toBe(runId)
      expect(names(server.provider.requestAt(0))).not.toContain('work_board')
    }),
  ))
