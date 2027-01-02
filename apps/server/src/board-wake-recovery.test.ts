import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { savePost } from '@harness/agent-loop/room-posts'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { InputId, ResponseId, RunId } from '@harness/contracts/ids'
import type { RoomId, ThreadId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import { Clock, Deferred, Effect, Stream } from 'effect'
import { Statement } from 'effect/sql'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reviewer } from './board-dispatch.fixture.ts'
import { charged, dispatchBarrier, recovery, savedProgress } from './board-wake-dispatch.fixture.ts'
import { makeBoardChanges, startBoardWakes } from './board-wakes.ts'
import { makeInterruptedRuns } from './interrupted-runs.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { createThread, pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { approveTeam, planningServer, startBoard } from './team-board.fixture.ts'
import { runsEnded } from './thread-requests.fixture.ts'

const interrupted =
  '{"interrupted":"The user sent a message, so this wait ended without a signal."}'

type Room = Effect.Success<typeof deliveryRoom>

type Board = Effect.Success<ReturnType<typeof startBoard>>['board']

type Server = Effect.Success<ReturnType<typeof planningServer>>

const draft = {
  _tag: 'InputQueued',
  inputId: InputId.make('private'),
  text: 'Review my draft.',
  attachments: [],
  mentions: [],
  delivery: 'Interrupt',
} as const

const park = Effect.fnUntraced(function* ({ store }: Room, board: Board, wait: ToolCallIdentity) {
  const { threadId, runId, toolCallId } = wait
  const responseId = ResponseId.make('waiting')
  const condition = { until: 'Ready' } as const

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

const openSolo = (board: Board, identity: ToolCallIdentity) =>
  Effect.flatMap(board.openTeam(identity, {}), (opened) =>
    opened._tag === 'Opened'
      ? Effect.succeed(opened.receipt)
      : Effect.die('Expected a Board without a question'),
  )

const ready = Effect.fnUntraced(function* (fixture: Room, source: ThreadId, signalled = true) {
  const { sql } = fixture
  const session = yield* startBoard({ ...fixture, source })
  const { plan, asSource, board } = session

  const { objective } = yield* asSource(
    source === fixture.source
      ? approveTeam({ ...session, store: fixture.store }, plan('open'))
      : openSolo(board, plan('open')),
  )

  const create = asSource(
    board.mutate(plan('create'), {
      objective,
      revision: 1,
      action: { _tag: 'Create', title: 'Build', expected: 'Artifact', needs: [] },
    }),
  )

  const wait = plan('listen')

  if (signalled) {
    yield* create
  }

  yield* asSource(park(fixture, board, wait))

  const [pending] = yield* sql<{ room: RoomId; groupId: string }>`
    SELECT b.room,b.group_id AS groupId FROM board_waits w
    JOIN board_objectives o ON o.id=w.objective JOIN team_boards b USING(room)
    WHERE w.thread_id=${source}
  `

  expect(yield* sql`SELECT 1 FROM board_pending_signals WHERE thread_id=${source}`).toHaveLength(
    signalled ? 1 : 0,
  )

  return {
    ...wait,
    ...(yield* Effect.fromNullishOr(pending)),
    charge: asSource(board.resumeBoard(wait)),
  }
})

type Wait = Effect.Success<ReturnType<typeof ready>>

const queueDraft = Effect.fnUntraced(function* (
  { store, source }: Room,
  { runId, toolCallId, charge }: Wait,
  stage: string,
) {
  if (stage === 'charged') {
    expect(yield* charge).toBe(true)
  }

  yield* store.append(source, draft)

  if (stage === 'interrupted') {
    yield* store.append(source, {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId,
      outcome: { _tag: 'Completed', content: interrupted },
    })
  }

  if (stage === 'paused') {
    yield* store.append(source, {
      _tag: 'RunPaused',
      reason: 'InvalidRequest',
      runId,
      message: 'WorkingDirectoryMissing',
    })
  }
})

const joinedOnce = Effect.fnUntraced(function* (
  { source, sql }: Room,
  server: Server,
  { runId, toolCallId }: Wait,
  stage: string,
) {
  const history = yield* runsEnded(server, source, 1)
  const request = server.provider.requestAt(0)

  expect(server.provider.requests).toHaveLength(1)
  expect(request.runId).toBe(runId)
  expect(request.messages.at(-1)).toMatchObject({ _tag: 'UserMessage', text: draft.text })
  expect(tagged(history, 'RunCancelled')).toEqual([])

  expect(tagged(history, 'InputAccepted')).toMatchObject([
    { runId },
    { inputId: draft.inputId, runId },
  ])

  expect(tagged(history, 'ToolCallFinished')).toMatchObject([
    {
      runId,
      toolCallId,
      outcome: {
        _tag: 'Completed',
        content: stage === 'charged' ? expect.stringContaining('"cause":"Ready"') : interrupted,
      },
    },
  ])

  expect(yield* sql`SELECT settled FROM board_waits`.values).toEqual([[1]])
})

test.each(['parked', 'charged', 'interrupted', 'paused'])(
  'sending a saved DM again after a restart joins the %s run once',
  (stage) =>
    run(
      Effect.gen(function* () {
        const fixture = yield* deliveryRoom
        const wait = yield* ready(fixture, fixture.source)

        yield* queueDraft(fixture, wait, stage)

        const server = yield* planningServer(fixture, [reply('Reviewed.')])

        yield* server.execution.submit({
          id: fixture.source,
          inputId: draft.inputId,
          text: draft.text,
        })

        yield* joinedOnce(fixture, server, wait, stage)
      }),
    ),
)

test.each(['unsignalled', 'parked', 'charged', 'interrupted'])(
  'a restart delivers the DM that was saved for a %s run',
  (stage) =>
    run(
      Effect.gen(function* () {
        const fixture = yield* deliveryRoom
        const { database, source } = fixture
        const wait = yield* ready(fixture, source, stage !== 'unsignalled')

        yield* queueDraft(fixture, wait, stage)

        const runs = yield* makeInterruptedRuns(database, () => false)
        const server = yield* planningServer(fixture, [reply('Reviewed.')])

        yield* runs.resume(server.execution)

        yield* joinedOnce(fixture, server, wait, stage)
      }),
    ),
)

test('a revoked wait does not cancel the run that answered a DM and asks the user', () =>
  run(
    Effect.gen(function* () {
      const room = yield* recovery(Effect.void, undefined, () =>
        Stream.make(
          toolCall('ask', 'path', { questions: [{ question: 'Which file?' }] }),
          responseEnded('ToolUse'),
        ),
      )

      const { target, store, database, directory, execution, withdraw, released } = room

      yield* withdraw

      yield* execution.submit({ id: target, inputId: draft.inputId, text: draft.text })

      const asked = yield* released

      expect(asked.at(-1)).toMatchObject({ _tag: 'QuestionAsked', runId: reviewer })

      const { probe, started, drain } = dispatchBarrier()

      const server = yield* planningServer({ id: target, database, directory }, []).pipe(
        Effect.provideService(Statement.CurrentTransformer, probe),
      )

      yield* started

      yield* drain(server)

      yield* pollUntil(store.read(target), () => !server.execution.agentBusy(target))

      expect(yield* store.read(target)).toEqual(asked)
    }),
  ))

test.each([
  { stage: 'saved', ended: [] },
  { stage: 'running', ended: [{ runId: reviewer }] },
])(
  'a message that is $stage when the dispatcher retires its wait does not lose its run',
  ({ stage, ended }) =>
    run(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const retired = yield* Deferred.make<void>()

        const room = yield* recovery(Effect.void, undefined, () =>
          Stream.unwrap(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(reply('Reviewed.')()),
            ),
          ),
        )

        const { execution, target, store, sql, withdraw } = room

        yield* withdraw

        const arrive =
          stage === 'saved'
            ? Effect.orDie(store.append(target, draft))
            : Effect.andThen(
                execution.submit({ id: target, inputId: draft.inputId, text: draft.text }),
                Deferred.await(started),
              )

        const cancel: typeof execution.cancel = (id, target) =>
          arrive.pipe(
            Effect.andThen(execution.cancel(id, target)),
            Effect.ensuring(Deferred.succeed(retired, undefined)),
          )

        yield* startBoardWakes(
          sql,
          sql,
          { ...execution, cancel },
          makeBoardChanges(),
          true,
          store,
          undefined,
        )

        yield* Deferred.await(retired)

        yield* Deferred.succeed(release, undefined)

        const history = yield* pollUntil(store.read(target), () => !execution.agentBusy(target))

        expect(tagged(history, 'RunCancelled')).toEqual([])
        expect(tagged(history, 'RunEnded')).toMatchObject(ended)
      }),
    ),
)

test('a run that lost access before a crash in its first response ends after the restart', () =>
  run(
    Effect.gen(function* () {
      const { target, store, database, directory, allow } = yield* charged

      yield* allow(false)

      yield* store.appendBatch(target, savedProgress(reviewer, 'partial'))

      const server = yield* planningServer({ id: target, database, directory }, [])

      const history = yield* pollUntil(
        store.read(target),
        (events) => tagged(events, 'RunCancelled').length > 0,
      )

      expect(tagged(history, 'RunCancelled')).toMatchObject([
        { runId: reviewer, cause: 'BoardWait' },
      ])

      expect(server.provider.requests).toEqual([])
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

      yield* sql`UPDATE threads SET read_only=1 WHERE id=${paid.threadId}`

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
