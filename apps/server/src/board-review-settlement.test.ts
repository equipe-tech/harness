import { expect, test } from 'bun:test'
import { join } from 'node:path'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { residentDatabaseWorkers, WriterOperation } from '@harness/agent-loop/thread-database'
import { InputId, RunId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/ids'
import { Clock, Deferred, Effect, FileSystem, Logger } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { deleteBackgroundCommand } from './background-watch.ts'
import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { boundary, create, finishTask, waitingPeer } from './board-review-readiness.fixture.ts'
import { parkReady } from './board-wake-dispatch.fixture.ts'
import { createThread, pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { goal, planningServer, startBoard } from './team-board.fixture.ts'
import { fails, startedTests } from './thread-requests.events.fixture.ts'
import { conversation, requestServer, runsEnded } from './thread-requests.fixture.ts'

type Team = Effect.Success<typeof dispatched>

type Server = Effect.Success<ReturnType<typeof requestServer>>

const parkReview = Effect.fnUntraced(function* ({ board, store, source, plan, asSource }: Team) {
  const identity = plan('review')
  const { runId, toolCallId } = identity
  const end = boundary(runId, 'Continue')
  const wait = { until: 'Review' } as const

  yield* store.append(source, {
    _tag: 'ItemCompleted',
    runId,
    responseId: end.responseId,
    item: { _tag: 'ToolCall', name: 'wait_board', toolCallId, arguments: wait },
  })

  yield* asSource(board.parkBoard(identity, wait, end))
})

const parkAfterTakeover = Effect.fnUntraced(function* (team: Team) {
  yield* team.store.append(team.source, {
    _tag: 'ThreadRequestClosed',
    request: team.receipt.inputId,
    status: 'taken_over',
    targetRun: reviewer,
  })

  yield* parkReview(team)
})

const pausedListener = Effect.fnUntraced(function* (team: Team) {
  const { database, project, sql } = team
  const source = yield* createThread(database, project)
  const other = yield* startBoard({ ...team, source })
  const { asSource, plan, board, audience, inputId } = other
  const direction = { threadId: source, inputId, audience: yield* audience }
  const { objective } = yield* asSource(board.open(plan('other'), goal, direction))

  yield* asSource(board.mutate(plan('build'), { objective, revision: 1, action: create }))

  yield* asSource(parkReady({ ...team, ...other }, plan('ready')))

  const [listener] = yield* sql<{
    readonly room: RoomId
  }>`SELECT room FROM board_pending_signals WHERE thread_id=${source}`

  const { room } = yield* Effect.fromNullishOr(listener)

  yield* sql`INSERT INTO room_budgets(room,preset,deadline) VALUES (${room},'autonomous',0)`

  const started = yield* Deferred.make<void>()
  const budgets: Array<unknown> = []

  const probe: Statement.Transformer = (statement) => {
    const [query, params] = statement.compile()

    if (query.includes('LEFT JOIN room_budgets')) {
      budgets.push(params[0])

      Deferred.doneUnsafe(started, Effect.void)
    }

    return Effect.succeed(statement)
  }

  const startup = Effect.gen(function* () {
    yield* Deferred.await(started)

    expect(budgets).toContain(room)

    budgets.length = 0
  })

  return { startup, probe, budgets, room }
})

const observe = Effect.fnUntraced(function* (team: Team, server: Server) {
  const { source, target, sql, plan } = team
  const { runId, toolCallId } = plan('review')
  const changes: Array<unknown> = []
  const inputs = tagged(yield* server.store.read(target), 'InputQueued')

  yield* server.execution.changes.onBoardChange((change) => {
    changes.push(change)
  })

  expect(yield* sql`SELECT state FROM board_waits WHERE until='Review'`.values).toEqual([
    ['Waiting'],
  ])

  expect(yield* sql`SELECT revision FROM board_reviews`.values).toEqual([])

  return Effect.gen(function* () {
    expect(yield* sql`SELECT revision,actor FROM board_reviews`.values).toEqual([[5, target]])
    expect(changes).toContainEqual({ thread: target })
    expect(changes).not.toContain('Retired')

    const events = yield* runsEnded(server, source, 1)

    expect(tagged(events, 'ToolCallFinished')).toMatchObject([
      { runId, toolCallId, outcome: { _tag: 'Completed' } },
    ])

    expect(tagged(events, 'RunEnded')).toMatchObject([{ runId }])
    expect(tagged(events, 'InputQueued')).toHaveLength(1)
    expect(tagged(yield* server.store.read(target), 'InputQueued')).toEqual(inputs)
    expect(yield* sql`SELECT state FROM board_reviews`.values).toEqual([['Consumed']])

    expect(yield* sql`SELECT author,thread_id,counted,cause FROM room_wakes`.values).toEqual([
      [target, source, 1, 'Board'],
    ])

    expect(yield* sql`SELECT * FROM room_posts`).toEqual([])
  })
})

test('cancelling the last saved check wakes the reviewer without another Board change', () =>
  run(
    Effect.gen(function* () {
      const team = yield* waitingPeer
      const { target, sql, store } = team
      const startedAt = yield* Clock.currentTimeMillis

      for (const id of [15, 16]) {
        yield* savedWatches(sql).save({
          threadId: target,
          runId: reviewer,
          name: 'Build',
          id,
          watch: {
            target: { kind: 'check', command: 'exit 1', interval: 60 },
            startedAt,
            deadline: startedAt + 600_000,
          },
        })
      }

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('takeover'), reviewer),
        {
          _tag: 'RunEnded',
          runId: reviewer,
          waits: [
            { id: 15, runId: reviewer },
            { id: 16, runId: reviewer },
          ],
        },
      ])

      yield* parkAfterTakeover(team)

      const server = yield* planningServer(team, [reply('Reviewed.')])
      const { background, watches } = server.execution

      yield* pollUntil(store.read(target), () => watches?.list(target).length === 2)

      const cancel = (commandId: number) =>
        deleteBackgroundCommand(background, { id: target, commandId, startedAt }, watches)

      yield* cancel(15)

      expect(yield* sql`SELECT id FROM background_waits`.values).toEqual([[16]])

      const reviewed = yield* observe(team, server)

      yield* cancel(16)

      yield* reviewed
    }),
  ))

test('a silent peer command exit wakes only the parked reviewer after the invitation ends', () =>
  run(
    Effect.gen(function* () {
      const team = yield* dispatched
      const { source, target, store, database, directory, project } = team
      const fs = yield* FileSystem.FileSystem

      yield* finishTask(team)

      yield* parkReview(team)

      const start = turn('exec', 'build', {
        code: `await tools.background_command({ action:"start", command:"mkfifo gate && exec 3<>gate; printf ready; read line <&3", completion:"silent" })`,
      })

      const provider = conversation(
        new Map([
          [source, [reply('Reviewed.')]],
          [target, [start, reply('Started.')]],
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

      const background = yield* Effect.fromNullishOr(server.execution.background)

      yield* runsEnded(server, target, 1)

      yield* pollUntil(
        store.read(source),
        (events) =>
          tagged(events, 'ThreadRequestClosed').length === 1 &&
          background.list(target)[0]?.lastLine === 'ready',
      )

      const reviewed = yield* observe(team, server)

      yield* fs.writeFileString(join(project, 'gate'), 'go\n')

      const saved = yield* pollUntil(
        store.read(target),
        (events) =>
          tagged(events, 'CommandSessionClosed').length === 1 && !background.exits.has(target),
      )

      expect(tagged(saved, 'CommandSessionClosed')).toMatchObject([
        { reason: 'Exited', background: { completion: 'silent', status: 'completed' } },
      ])

      yield* reviewed
    }),
  ))

const recovery = Effect.fnUntraced(function* (
  team: Team,
  listener: Effect.Success<ReturnType<typeof pausedListener>>,
) {
  const { target } = team
  const { startup, probe, budgets, room } = listener
  const release = yield* Deferred.make<void>()

  const hold: Statement.Transformer = (statement, ...args) => {
    const [query, params] = statement.compile()

    return query.includes('SELECT id, name, ready, input_id AS inputId') && params.includes(target)
      ? Effect.as(Deferred.await(release), statement)
      : probe(statement, ...args)
  }

  const server = yield* planningServer(team, [reply('Reviewed.')]).pipe(
    Effect.provideService(Statement.CurrentTransformer, hold),
  )

  yield* startup

  return { server, budgets, room, resume: Deferred.succeed(release, undefined) }
})

test('releasing a saved wait alone wakes review after the peer loses its follow-up', () =>
  run(
    Effect.gen(function* () {
      const team = yield* waitingPeer
      const { store, target, sql } = team
      const runId = RunId.make('later')

      yield* store.appendBatch(target, [
        startedTests(reviewer, 12),
        ...startedInput(InputId.make('takeover'), reviewer),
        { _tag: 'RunEnded', runId: reviewer, waits: [{ id: 12, runId: reviewer }] },
        {
          _tag: 'CommandSessionClosed',
          runId: reviewer,
          sessionId: 12,
          reason: 'Exited',
          background: { name: 'Tests', completion: 'resume', status: 'completed', finishedAt: 2 },
        },
        ...startedInput(InputId.make('later'), runId),
        fails(runId),
      ])

      yield* parkAfterTakeover(team)

      const { server, budgets, room, resume } = yield* recovery(team, yield* pausedListener(team))
      const before = yield* store.read(target)
      const inbox = yield* server.execution.changes.subscribe(target)
      const reviewed = yield* observe(team, server)

      expect(yield* sql`SELECT id FROM background_waits`.values).toEqual([[12]])

      yield* resume

      yield* inbox.take

      expect(yield* sql`SELECT id FROM background_waits`).toEqual([])

      expect(yield* store.read(target)).toEqual(before)

      yield* reviewed

      expect(budgets).not.toContain(room)
    }),
  ))

const recoveredCheck = Effect.gen(function* () {
  const team = yield* waitingPeer
  const { target, store, sql } = team
  const runId = RunId.make('later')
  const watches = savedWatches(sql)

  yield* watches.save({
    threadId: target,
    runId: reviewer,
    id: 12,
    name: 'Build',
    watch: {
      target: { kind: 'check', command: 'true', interval: 60 },
      startedAt: 1,
      deadline: 60_000,
    },
  })

  yield* store.appendBatch(target, [
    ...startedInput(InputId.make('takeover'), reviewer),
    { _tag: 'RunEnded', runId: reviewer, waits: [{ id: 12, runId: reviewer }] },
    ...startedInput(InputId.make('later'), runId),
    fails(runId),
  ])

  yield* watches.settle(target, 12, { result: 'met', finishedAt: 10, output: 'Built', exitCode: 0 })

  yield* parkAfterTakeover(team)

  yield* sql`CREATE TRIGGER reject_closure BEFORE INSERT ON thread_events
    WHEN json_extract(NEW.payload, '$._tag')='CommandSessionClosed'
      AND json_extract(NEW.payload, '$.sessionId')=12
    BEGIN SELECT RAISE(ABORT, 'reject closure'); END`

  return team
})

test('a failed closure keeps the check blocking review until one committed recovery', () =>
  run(
    Effect.gen(function* () {
      const team = yield* recoveredCheck
      const { target, database, sql } = team
      const listener = yield* pausedListener(team)
      const failure = yield* Deferred.make<unknown>()

      const logger = Logger.make(({ message, logLevel }) => {
        if (logLevel === 'Warn') {
          Deferred.doneUnsafe(failure, Effect.succeed(message))
        }
      })

      yield* Effect.gen(function* () {
        const { server, budgets, room, resume } = yield* recovery(team, listener).pipe(
          Effect.provideService(WriterOperation, 'Room'),
        )

        const { store, execution } = server
        const reviewed = yield* observe(team, server)
        const notified = yield* Deferred.make<void>()
        const changes: Array<unknown> = []

        yield* execution.changes.onBoardChange((change) => {
          changes.push(change)

          Deferred.doneUnsafe(notified, Effect.void)
        })

        const before = yield* store.read(target)
        const clock = yield* TestClock.testClockWith(Effect.succeed)
        const prior = new Set(clock.stateUnsafe().sleeps.map(([, latch]) => latch))

        yield* resume

        expect(yield* Deferred.await(failure)).toMatchObject([
          expect.any(String),
          { id: target, reason: 'ThreadStoreError' },
        ])

        const [retry] = yield* TestClock.withLive(
          pollUntil(
            Effect.sync(() => clock.stateUnsafe().sleeps.filter(([, latch]) => !prior.has(latch))),
            (sleeps) => sleeps.length > 0,
          ),
        )

        expect(yield* store.read(target)).toEqual(before)
        expect(yield* sql`SELECT id FROM background_waits`.values).toEqual([[12]])
        expect(yield* team.ready).toEqual([])
        expect(yield* sql`SELECT revision FROM board_reviews`).toEqual([])
        expect(yield* sql`SELECT revision FROM board_reports`).toEqual([])
        expect(yield* sql`SELECT id FROM room_wakes`).toEqual([])
        expect(changes).toEqual([])

        yield* sql`DROP TRIGGER reject_closure`

        yield* TestClock.setTime((yield* Effect.fromNullishOr(retry))[0])

        yield* Deferred.await(notified)

        expect(changes[0]).toEqual({ thread: target })
        expect(yield* sql`SELECT id FROM background_waits`).toEqual([])

        expect(tagged(yield* store.read(target), 'CommandSessionClosed')).toMatchObject([
          {
            sessionId: 12,
            runId: reviewer,
            reason: 'Exited',
            background: { status: 'completed', exitCode: 0 },
          },
        ])

        yield* TestClock.withLive(reviewed)

        expect(budgets).not.toContain(room)
      }).pipe(
        Effect.scoped,
        Effect.provide(residentDatabaseWorkers(database)),
        Effect.provide(Logger.layer([logger])),
        Effect.provide(TestClock.layer()),
      )
    }),
  ))
