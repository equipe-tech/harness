import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost } from '@harness/agent-loop/room-posts'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { InputId, ResponseId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { Clock, Deferred, Effect, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import {
  createThread,
  pollUntil,
  reply,
  run,
  serve,
  startedInput,
  tagged,
} from './scenario.test-utils.ts'
import { goal, planningServer, startBoard } from './team-board.fixture.ts'
import { names, runsEnded, scripted } from './thread-requests.fixture.ts'

type Room = Effect.Success<typeof deliveryRoom>

type Server = Effect.Success<ReturnType<typeof planningServer>>

const draft = {
  _tag: 'InputQueued',
  inputId: InputId.make('private'),
  text: 'Review my draft.',
  attachments: [],
  mentions: [],
  delivery: 'FollowUp',
} as const

const park = Effect.fnUntraced(function* (
  { store }: Room,
  board: Effect.Success<typeof dispatched>['board'],
  wait: ToolCallIdentity,
  until: 'Ready' | 'Help',
) {
  const { threadId, runId, toolCallId } = wait
  const responseId = ResponseId.make('waiting')
  const condition = { until }

  yield* store.append(threadId, {
    _tag: 'ItemCompleted',
    runId,
    responseId,
    item: { _tag: 'ToolCall', toolCallId, name: 'wait_board', arguments: condition },
  })

  yield* board.parkBoard(wait, condition, {
    _tag: 'ResponseEnded',
    runId,
    responseId,
    decision: 'Continue',
    model: 'stub',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    promptCharacters: 0,
  })
})

const ready = Effect.fnUntraced(function* (fixture: Room, source: ThreadId) {
  const { sql } = fixture
  const { plan, asSource, board, audience, inputId } = yield* startBoard({ ...fixture, source })
  const direction = { threadId: source, inputId, audience: yield* audience }
  const { objective } = yield* asSource(board.open(plan('open'), goal, direction))

  yield* asSource(
    board.mutate(plan('create'), {
      objective,
      revision: 1,
      action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
    }),
  )

  const wait = plan('listen')

  yield* asSource(park(fixture, board, wait, 'Ready'))

  const [pending] = yield* sql<{ room: RoomId; groupId: string }>`
    SELECT s.room,b.group_id AS groupId FROM board_pending_signals s
    JOIN team_boards b USING(room) WHERE s.thread_id=${source}
  `

  return {
    ...wait,
    ...(yield* Effect.fromNullishOr(pending)),
    charge: asSource(board.resumeBoard(wait)),
  }
})

const failCheckout = (fixture: Room, wait: Effect.Success<ReturnType<typeof ready>>) =>
  Effect.gen(function* () {
    const { source, database, directory, project } = fixture
    const fs = yield* FileSystem.FileSystem
    const provider = scripted(reply('Unexpected turn.'))
    const execution = yield* serve(database, provider, directory)

    yield* fs.rename(project, project + '-moved')

    const wake = execution.resumeAgent(source, {
      board: wait.runId,
      toolCallId: wait.toolCallId,
      phase: 'Takeover',
    })

    expect(yield* Effect.flip(wake)).toMatchObject({ reason: 'WorkingDirectoryMissing' })
    expect(provider.requests).toEqual([])

    yield* fs.rename(project + '-moved', project)
  }).pipe(Effect.scoped)

test.each(['parked', 'revoked', 'previously paused'])(
  'a failed takeover of a %s wait runs the saved DM on restart after checkout restoration',
  (stage) =>
    run(
      Effect.gen(function* () {
        const fixture = yield* deliveryRoom
        const { store, source, sql } = fixture
        const wait = yield* ready(fixture, source)
        const { runId, toolCallId } = wait
        const { inputId } = draft

        if (stage === 'revoked') {
          yield* fixture.allow(false)
        }

        yield* store.append(source, draft)

        if (stage === 'previously paused') {
          yield* store.append(source, {
            _tag: 'RunPaused',
            reason: 'InvalidRequest',
            runId,
            message: 'WorkingDirectoryMissing',
          })
        } else {
          yield* failCheckout(fixture, wait)
        }

        expect(yield* sql`SELECT takeover,settled FROM board_waits`.values).toEqual([[inputId, 0]])

        const server = yield* planningServer(fixture, [reply('Private review.')])
        const history = yield* runsEnded(server, source, 1)
        const request = server.provider.requestAt(0)

        expect(server.provider.requests).toHaveLength(1)
        expect(request.runId).not.toBe(runId)
        expect(names(request)).not.toContain('work_board')
        expect(tagged(history, 'RunCancelled')).toMatchObject([{ runId }])

        expect(tagged(history, 'ToolCallFinished')).toMatchObject([
          { runId, toolCallId, outcome: { _tag: 'Cancelled' } },
        ])

        expect(tagged(history, 'InputAccepted')).toMatchObject([
          { runId },
          { inputId, runId: request.runId },
        ])

        expect(yield* sql`SELECT settled FROM board_waits`.values).toEqual([[1]])
      }),
    ),
)

const dispatchBarrier = () => {
  const marker = ThreadId.make('dispatch-barrier')
  let started = Deferred.makeUnsafe<void>()

  const probe: Statement.Transformer = (statement) => {
    const [query, params] = statement.compile()

    if (params.includes(marker) && query.includes('FROM board_waits w JOIN threads')) {
      Deferred.doneUnsafe(started, Effect.void)
    }

    return Effect.succeed(statement)
  }

  const pass = Effect.fnUntraced(function* ({ execution }: Server) {
    started = Deferred.makeUnsafe<void>()

    execution.changes.recheckBoard({ thread: marker })

    yield* Deferred.await(started)
  })

  return { probe, drain: (server: Server) => Effect.replicateEffect(pass(server), 2) }
}

test('a failed issuer takeover closes its parked peer without waiting for another change', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* dispatched
      const { source, target, project, store, sql, board, objective, plan } = fixture
      const { asSource, asTarget } = fixture
      const peer = { threadId: target, runId: reviewer, toolCallId: ToolCallId.make('peer') }
      const fs = yield* FileSystem.FileSystem

      yield* store.appendBatch(target, [fixture.receipt, fixture.accepted])

      yield* asSource(
        board.mutate(plan('create'), {
          objective,
          revision: 2,
          action: { _tag: 'Create', title: 'Review', expected: 'Report', needs: [] },
        }),
      )

      yield* asTarget(
        board.mutate(
          { ...peer, toolCallId: ToolCallId.make('claim') },
          {
            objective,
            revision: 3,
            action: { _tag: 'Claim' },
          },
        ),
      )

      yield* asTarget(park(fixture, board, peer, 'Help'))

      yield* asSource(park(fixture, board, plan('issuer'), 'Help'))

      yield* store.append(source, { ...draft, delivery: 'Interrupt' })

      yield* fs.rename(project, project + '-moved')

      const { probe, drain } = dispatchBarrier()

      const server = yield* planningServer(fixture, []).pipe(
        Effect.provideService(Statement.CurrentTransformer, probe),
      )

      yield* pollUntil(
        store.read(source),
        (history) =>
          tagged(history, 'RunCancelled').length === 1 && !server.execution.agentBusy(source),
      )

      yield* drain(server)

      expect(
        yield* sql`SELECT state,settled,json_extract(body,'$.state._tag') FROM board_waits
        JOIN board_tasks ON owner=thread_id WHERE thread_id=${target}`.values,
      ).toEqual([['Cancelled', 1, 'Suspended']])

      expect((yield* store.read(target)).slice(-2)).toMatchObject([
        { _tag: 'ToolCallFinished', toolCallId: peer.toolCallId, outcome: { _tag: 'Cancelled' } },
        { _tag: 'RunCancelled', runId: reviewer },
      ])

      expect(server.provider.requests).toEqual([])

      expect(
        yield* sql`SELECT takeover,settled FROM board_waits WHERE thread_id=${source}`.values,
      ).toEqual([['private', 0]])
    }),
  ))

test('a persisted disable retires a paid wake across restart without refund or replay', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { source, sql, store, allow } = fixture
      const { runId, toolCallId, charge } = yield* ready(fixture, source)

      expect(yield* charge).toBe(true)

      yield* allow(true)

      yield* allow(false)

      yield* allow(true)

      expect(yield* sql`SELECT state,settled FROM board_waits`.values).toEqual([['Cancelled', 0]])

      const server = yield* planningServer(fixture, [])

      const events = yield* pollUntil(
        store.read(source),
        (history) => tagged(history, 'RunCancelled').length > 0,
      )

      expect(tagged(events, 'ToolCallFinished')).toMatchObject([
        { runId, toolCallId, outcome: { _tag: 'Completed' } },
      ])

      expect(server.provider.requests).toEqual([])
      expect(yield* sql`SELECT state FROM board_signals`.values).toEqual([['Consumed']])
      expect(yield* sql`SELECT cause FROM room_wakes`.values).toEqual([['Board']])
    }),
  ))

const finalSlot = Effect.fnUntraced(function* (
  { sql, source, target, store, room }: Room,
  runId: RunId,
) {
  const now = yield* Clock.currentTimeMillis
  const watch = RunId.make('watch')

  yield* store.appendBatch(target, startedInput(InputId.make('watch'), watch))

  yield* savedWatches(sql).save({
    threadId: target,
    id: 32,
    runId: watch,
    name: 'Room: Build',
    watch: {
      target: { kind: 'room', room, until: 'post' },
      startedAt: now,
      deadline: now + 600_000,
    },
  })

  yield* store.append(target, { _tag: 'RunEnded', runId: watch, waits: [{ id: 32, runId: watch }] })

  yield* sql`
    WITH RECURSIVE previous(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM previous WHERE id<31)
    INSERT INTO room_wakes(thread_id,id,room,author,sequence,woken_at)
    SELECT ${target},id,${room},${source},id,${now - 600_000} FROM previous
  `

  const post = yield* savePost(sql, {
    threadId: source,
    runId,
    post: RoomPostId.make('refund'),
    text: 'Work',
  })

  expect(post.met).toEqual([target])
})

test('leaving with the only met Room watch refunds exactly one Board turn in the former Room', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { source, target, project, sql, database, room } = fixture
      const { runId } = yield* ready(fixture, source)
      const unrelated = yield* ready(fixture, yield* createThread(database, project))

      yield* sql`INSERT INTO room_budgets(room,preset,deadline) VALUES (${unrelated.room},'autonomous',0)`

      yield* finalSlot(fixture, runId)

      const reached = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const startup = yield* Deferred.make<void>()
      const budgets: Array<unknown> = []
      const { probe, drain } = dispatchBarrier()

      const observe: Statement.Transformer = (statement, ...args) => {
        const [query, params] = statement.compile()

        if (query.includes('LEFT JOIN room_budgets')) {
          budgets.push(params[0])

          Deferred.doneUnsafe(startup, Effect.void)
        }

        if (
          query.includes('SELECT id, name, ready, input_id AS inputId') &&
          params.includes(target)
        ) {
          Deferred.doneUnsafe(reached, Effect.void)

          return Effect.as(Deferred.await(release), statement)
        }

        return probe(statement, ...args)
      }

      const server = yield* planningServer(fixture, [reply('Working.')]).pipe(
        Effect.provideService(Statement.CurrentTransformer, observe),
      )

      yield* Deferred.await(reached)

      yield* Deferred.await(startup)

      yield* drain(server)

      const used = sql`SELECT COUNT(*) FROM room_wakes WHERE room=${room} AND counted=1`.values

      expect(yield* used).toEqual([[32]])
      expect(server.provider.requests).toHaveLength(0)

      budgets.length = 0

      yield* fixture.policy.group({ action: 'remove', project, threads: [target] })

      yield* server.rooms.refresh

      yield* Deferred.succeed(release, undefined)

      yield* drain(server)

      expect(budgets).toContain(room)
      expect(budgets).not.toContain(unrelated.room)

      yield* runsEnded(server, source, 1)

      expect(yield* used).toEqual([[32]])
      expect(server.provider.requests).toHaveLength(1)

      expect(yield* sql`SELECT thread_id FROM room_wakes WHERE cause='Board'`.values).toEqual([
        [source],
      ])
    }),
  ))

test('after startup, unrelated input and a budget reset skip unaffected budgets and paid wakes', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { source, sql, project, database, directory } = fixture
      const first = yield* ready(fixture, source)
      const second = yield* ready(fixture, yield* createThread(database, project))
      const paid = yield* ready(fixture, yield* createThread(database, project))
      const id = yield* createThread(database, project)

      expect(yield* paid.charge).toBe(true)

      yield* sql`UPDATE board_objectives SET paused=1 WHERE room=${paid.room}`

      yield* sql`INSERT INTO room_budgets(room,preset,deadline)
        VALUES (${first.room},'autonomous',0),(${second.room},'autonomous',0)`

      const checked = yield* Deferred.make<void>()
      const probes: Array<unknown> = []
      let confirmations = 0

      const probe: Statement.Transformer = (statement) => {
        const [query, params] = statement.compile()

        if (
          query.includes('board_waits') &&
          query.includes('board_runs') &&
          params.includes(paid.threadId)
        ) {
          confirmations++

          Deferred.doneUnsafe(checked, Effect.void)
        }

        if (query.includes('LEFT JOIN room_budgets')) {
          probes.push(params[0])
        }

        return Effect.succeed(statement)
      }

      const server = yield* planningServer({ id, database, directory }, [reply('Unrelated.')]).pipe(
        Effect.provideService(Statement.CurrentTransformer, probe),
      )

      yield* Deferred.await(checked)

      expect(confirmations).toBe(1)
      expect(new Set(probes)).toEqual(new Set([first.room, second.room]))

      probes.length = 0

      yield* server.execution.submit({
        id,
        inputId: InputId.make('other'),
        text: 'A private question.',
      })

      yield* runsEnded(server, id, 1)

      yield* server.rooms.change({
        project,
        group: second.groupId,
        action: { _tag: 'SetBudget', room: second.room, budget: { preset: 'interactive' } },
      })

      yield* runsEnded(server, second.threadId, 1)

      expect(probes).toContain(second.room)
      expect(probes.filter((room) => room === first.room)).toHaveLength(0)
      expect(confirmations).toBe(1)

      expect(yield* sql`SELECT thread_id FROM room_wakes WHERE room=${second.room}`.values).toEqual(
        [[second.threadId]],
      )
    }),
  ))
