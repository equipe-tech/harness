import { expect, test } from 'bun:test'

import {
  residentDatabaseWorkers,
  serverDatabase,
  WriterOperation,
} from '@harness/agent-loop/thread-database'
import { projectThreadStatus } from '@harness/agent-loop/thread-status'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId } from '@harness/contracts/ids'
import { Context, Deferred, Effect, Layer, Stream } from 'effect'
import { TestClock } from 'effect/testing'

import {
  parkedRun,
  scriptedProvider,
  signal,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { makeBoardReports, pendingBoardReports } from './board-reports.ts'
import { timed } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, serve, tagged } from './scenario.test-utils.ts'
import { approveTeam, criteria, directedBoard, planningServer } from './team-board.fixture.ts'

const deliveryId = 'report-1'
const text = 'Import and build verified.'

const sealed = Effect.gen(function* () {
  const team = yield* directedBoard
  const { asSource, plan, source, store, sql } = team
  const { objective } = yield* asSource(approveTeam(team, plan('open')))

  yield* sql`
    INSERT INTO board_reviewers(objective, criteria, reviewer, generation, sealed_revision)
    VALUES (${objective}, ${criteria}, ${source}, 1, 1)
  `

  yield* sql`
    INSERT INTO board_reports(objective, revision, reviewer, delivery_id, assessment, text)
    VALUES (${objective}, 1, ${source}, ${deliveryId}, 'Evidence meets criteria.', ${text})
  `

  yield* store.append(source, { _tag: 'RunEnded', runId: plan('open').runId })

  const receipts = sql`
    SELECT objective, revision, reviewer AS recipient, delivery_id AS deliveryId,
      delivered_sequence AS sequence
    FROM board_reports WHERE delivered_sequence IS NOT NULL
  `

  const rejectReceipt = sql`
    CREATE TRIGGER reject_report_receipt BEFORE UPDATE OF delivered_sequence ON board_reports
    WHEN EXISTS (
      SELECT 1 FROM thread_events WHERE thread_id=NEW.reviewer AND sequence=NEW.delivered_sequence
        AND json_extract(payload, '$._tag')='BoardReportDelivered'
    )
    BEGIN
      SELECT RAISE(ABORT, 'Failed receipt');
    END
  `

  return { ...team, objective, receipts, rejectReceipt }
})

const delivery = Effect.gen(function* () {
  const team = yield* sealed
  const provider = scriptedProvider([])
  const execution = yield* serve(team.database, provider, team.directory)
  const deliver = yield* makeBoardReports(team.database, execution)

  return { ...team, deliver, execution, provider }
})

test('a reopened resident writer commits one DM event and receipt across racing and replayed dispatches', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, objective, source, target, receipts, sql } = yield* sealed
      const provider = scriptedProvider([])

      const dispatch = (restart: boolean) =>
        Effect.gen(function* () {
          const storage = yield* Effect.fromNullishOr(yield* serverDatabase(database))
          const execution = yield* serve(database, provider, directory)
          const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)
          const deliver = yield* makeBoardReports(database, execution)
          const before = yield* store.readForRun(source)
          const { cursor } = yield* Effect.fromNullishOr(yield* storage.workspaceChanges())
          let hints = 0

          yield* storage.subscribeHistory(source, () => hints++)

          expect(yield* pendingBoardReports(storage.reader)).toEqual(
            restart ? [] : [{ deliveryId, threadId: source }],
          )

          yield* Effect.all([deliver(deliveryId), deliver(deliveryId)], { concurrency: 2 }).pipe(
            Effect.provideService(WriterOperation, 'Room'),
          )

          const events = yield* store.readForRun(source)

          expect(events.map(({ _tag }) => _tag)).toEqual([
            'InputQueued',
            'InputAccepted',
            'QuestionAsked',
            'QuestionAnswered',
            'RunEnded',
            'BoardReportDelivered',
          ])

          expect(events.at(-1)).toEqual({
            _tag: 'BoardReportDelivered',
            objective,
            revision: 1,
            deliveryId,
            text,
            sequence: 6,
            recordedAt: expect.any(Number),
          })

          expect(projectThreadStatus(events, 0, false)).toEqual(
            projectThreadStatus(before, 0, false),
          )

          expect(yield* store.read(target)).toEqual([])
          expect(yield* pendingBoardReports(storage.reader)).toEqual([])
          expect(hints).toBe(restart ? 0 : 1)

          expect((yield* storage.workspaceChanges(cursor))?.changes).toEqual(
            restart ? [] : [{ kind: 'Thread', id: source }],
          )
        }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)

      yield* dispatch(false)

      yield* dispatch(true)

      expect(yield* receipts).toEqual([
        { objective, revision: 1, recipient: source, deliveryId, sequence: 6 },
      ])

      expect(yield* sql`SELECT revision FROM team_boards`.values).toEqual([[1]])
      expect(yield* sql`SELECT * FROM room_posts`).toEqual([])
      expect(yield* sql`SELECT * FROM room_unread`).toEqual([])
      expect(provider.requests).toEqual([])
    }),
  ))

test('a failed receipt rolls back the append and leaves the saved delivery retryable', () =>
  run(
    Effect.gen(function* () {
      const { objective, source, store, sql, deliver, receipts, rejectReceipt } = yield* delivery
      const before = yield* store.read(source)

      yield* rejectReceipt

      expect(yield* Effect.flip(deliver(deliveryId))).toMatchObject({ reason: 'Unavailable' })
      expect(yield* store.read(source)).toEqual(before)
      expect(yield* receipts).toEqual([])
      expect(yield* pendingBoardReports(sql)).toEqual([{ deliveryId, threadId: source }])

      yield* sql`DROP TRIGGER reject_report_receipt`

      yield* deliver(deliveryId)

      expect(yield* receipts).toEqual([
        { objective, revision: 1, recipient: source, deliveryId, sequence: 6 },
      ])
    }),
  ))

test('the dispatcher retries a failed report receipt on schedule without a refresh or provider turn', () =>
  timed(
    Effect.gen(function* () {
      const team = yield* sealed
      const { objective, source, store, sql, receipts, rejectReceipt } = team

      yield* rejectReceipt

      const { provider } = yield* planningServer(team, [])
      const clock = yield* TestClock.testClockWith(Effect.succeed)
      const retryAt = clock.currentTimeMillisUnsafe() + 2000

      yield* TestClock.withLive(
        pollUntil(
          Effect.sync(() => clock.stateUnsafe().sleeps),
          (sleeps) => sleeps.some(([deadline]) => deadline === retryAt),
        ),
      )

      expect(yield* pendingBoardReports(sql)).toEqual([{ deliveryId, threadId: source }])
      expect(yield* receipts).toEqual([])
      expect(tagged(yield* store.read(source), 'BoardReportDelivered')).toEqual([])

      yield* sql`DROP TRIGGER reject_report_receipt`

      yield* TestClock.setTime(retryAt)

      const saved = yield* TestClock.withLive(pollUntil(receipts, (rows) => rows.length > 0))

      expect(saved).toEqual([
        { objective, revision: 1, recipient: source, deliveryId, sequence: 6 },
      ])

      expect(tagged(yield* store.read(source), 'BoardReportDelivered')).toMatchObject([
        { objective, revision: 1, deliveryId, text, sequence: 6 },
      ])

      expect(yield* pendingBoardReports(sql)).toEqual([])
      expect(provider.requests).toEqual([])
    }),
  ))

test('the writer rechecks current access, disposition and sealed contents without consuming a blocked report', () =>
  run(
    Effect.gen(function* () {
      const { source, store, sql, project, allow, deliver, receipts } = yield* delivery
      const before = yield* store.read(source)
      const [pending] = yield* pendingBoardReports(sql)
      const id = yield* Effect.fromNullishOr(pending?.deliveryId)

      const changes = [
        [allow(false), allow(true)],
        [
          sql`INSERT INTO projects(path, removed_at) VALUES (${project}, 1)
            ON CONFLICT(path) DO UPDATE SET removed_at=1`,
          sql`UPDATE projects SET removed_at=NULL WHERE path=${project}`,
        ],
        [
          sql`INSERT INTO board_reservations VALUES (${source}, 'Delete', 'instance')`,
          sql`DELETE FROM board_reservations`,
        ],
        [
          sql`INSERT INTO board_reservations VALUES (${source}, 'Restore', 'instance')`,
          sql`DELETE FROM board_reservations`,
        ],
        [
          sql`INSERT INTO thread_starts(id, origin_input, request, started_at)
            VALUES (${source}, 'starting', '{}', 1)`,
          sql`DELETE FROM thread_starts`,
        ],
        [
          sql`UPDATE threads SET read_only=1 WHERE id=${source}`,
          sql`UPDATE threads SET read_only=0 WHERE id=${source}`,
        ],
      ] as const

      for (const [block, restore] of changes) {
        yield* block

        yield* deliver(id)

        expect(yield* receipts).toEqual([])
        expect(yield* pendingBoardReports(sql)).toEqual([])
        expect(yield* store.read(source)).toEqual(before)

        yield* restore
      }

      yield* sql`UPDATE board_reports SET text=' '`

      yield* deliver(id)

      expect(yield* receipts).toEqual([])

      yield* sql`UPDATE board_reports SET text=${text}`

      yield* deliver(id)

      expect(tagged(yield* store.read(source), 'BoardReportDelivered')).toMatchObject([
        { deliveryId, text },
      ])
    }),
  ))

test('departure holds the report and a new reviewer cannot receive the former delivery', () =>
  run(
    Effect.gen(function* () {
      const { sql, source, target, policy, project, store, deliver, receipts, objective } =
        yield* delivery

      yield* policy.group({ action: 'remove', project, threads: [source] })

      yield* deliver(deliveryId)

      yield* sql`UPDATE board_reviewers SET reviewer=${target}, generation=2, sealed_revision=2`

      yield* sql`
        INSERT INTO board_reports(objective, revision, reviewer, delivery_id, assessment, text)
        VALUES (${objective}, 2, ${target}, 'replacement', 'Evidence meets criteria.', ${text})
      `

      yield* deliver(deliveryId)

      expect(yield* receipts).toEqual([])

      yield* deliver('replacement')

      expect(yield* receipts).toEqual([
        { objective, revision: 2, recipient: target, deliveryId: 'replacement', sequence: 1 },
      ])

      expect(tagged(yield* store.read(source), 'BoardReportDelivered')).toEqual([])

      expect(yield* store.read(target)).toMatchObject([
        { _tag: 'BoardReportDelivered', deliveryId: 'replacement', text },
      ])
    }),
  ))

test('a busy private run keeps the report pending until release asks for a new dispatch', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source, sql, store, receipts } = yield* sealed
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const retry = yield* Deferred.make<void>()

      const provider = scriptedProvider([
        () =>
          Stream.fromEffectDrain(signal(started).pipe(Effect.andThen(Deferred.await(finish)))).pipe(
            Stream.concat(reply('Private result.')()),
          ),
      ])

      const execution = yield* serve(database, provider, directory)
      const deliver = yield* makeBoardReports(database, execution)

      yield* execution.submit({
        id: source,
        inputId: InputId.make('private'),
        text: 'Private question.',
      })

      yield* Deferred.await(started)

      yield* execution.changes.onBoardChange((id) => {
        if (
          id !== 'Retired' &&
          'thread' in id &&
          id.thread === source &&
          !execution.agentBusy(source)
        ) {
          Deferred.doneUnsafe(retry, Effect.void)
        }
      })

      yield* deliver(deliveryId)

      expect(yield* receipts).toEqual([])
      expect(yield* pendingBoardReports(sql)).toEqual([{ deliveryId, threadId: source }])

      yield* signal(finish)

      yield* Deferred.await(retry)

      yield* deliver(deliveryId)

      const events = yield* store.read(source)

      expect(events.slice(-2).map(({ _tag }) => _tag)).toEqual(['RunEnded', 'BoardReportDelivered'])
      expect(tagged(events, 'InputQueued')).toHaveLength(2)
      expect(tagged(events, 'RunCancelled')).toEqual([])
      expect(provider.requests).toHaveLength(1)
    }),
  ))

test('an attached follower sees the committed report while unrelated private work stays parked', () =>
  run(
    Effect.gen(function* () {
      const { execution, provider, source, store, deliver } = yield* delivery

      yield* store.appendBatch(source, parkedRun({ wait: 'private' }))

      const before = yield* store.read(source)

      const outputs = yield* execution
        .follow({ id: source, after: before.length - 1, resume: false })
        .pipe(
          Stream.tap((output) =>
            output._tag === 'EventAppended' && output.event._tag === 'ToolCallStarted'
              ? deliver(deliveryId)
              : Effect.void,
          ),
          Stream.take(2),
          Stream.runCollect,
        )

      expect(outputs).toMatchObject([
        { event: { _tag: 'ToolCallStarted', sequence: 10 } },
        { event: { _tag: 'BoardReportDelivered', sequence: 11, text } },
      ])

      expect(projectThreadStatus(yield* store.read(source), 0, false)).toEqual(
        projectThreadStatus(before, 0, false),
      )

      expect(provider.requests).toEqual([])
    }),
  ))

test('a late committed signal cannot rewind a newer private draft or repeat the saved report', () =>
  run(
    Effect.gen(function* () {
      const { database, directory, source } = yield* sealed
      const started = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const delayed = yield* Deferred.make<() => void>()

      const provider = scriptedProvider([
        () =>
          Stream.make({ _tag: 'TextDelta', text: 'Private' }).pipe(
            Stream.concat(Stream.fromEffectDrain(signal(started))),
            Stream.concat(Stream.fromEffectDrain(Deferred.await(finish))),
            Stream.concat(reply('Private')()),
          ),
      ])

      const execution = yield* serve(database, provider, directory)

      const deliver = yield* makeBoardReports(database, {
        ...execution,
        signalCommitted: (id, event) =>
          Deferred.doneUnsafe(
            delayed,
            Effect.succeed(() => execution.signalCommitted?.(id, event)),
          ),
      })

      yield* deliver(deliveryId)

      const notify = yield* Deferred.await(delayed)

      yield* execution.submit({ id: source, inputId: InputId.make('new'), text: 'New question.' })

      yield* Deferred.await(started)

      const outputs = yield* execution.follow({ id: source, after: 5, resume: false }).pipe(
        Stream.tap((output) => {
          if (output._tag !== 'TextDelta') {
            return Effect.void
          }

          notify()

          expect(execution.tail(source)?.sequence).toBe(8)

          return signal(finish)
        }),
        Stream.runCollect,
      )

      expect(
        outputs.map((output) =>
          output._tag === 'TextDelta' ? output.text : output.event.sequence,
        ),
      ).toEqual([6, 7, 8, 'Private', 9, 10, 11])
    }),
  ))
