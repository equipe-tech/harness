import { expect, test } from 'bun:test'

import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Fiber } from 'effect'
import { Statement } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { scenario } from './resident-history.fixture.ts'
import { residentDatabaseWorkers } from './thread-database.ts'
import { readInputReceiptEvents, ThreadStore } from './thread-store.ts'

const thread = ThreadId.make('resident')
const runId = RunId.make('next')
const inputId = InputId.make('request')

const queued = {
  _tag: 'InputQueued',
  delivery: 'FollowUp',
  inputId,
  text: 'Review',
  mentions: [],
  attachments: [],
} as const

const ended = { _tag: 'RunEnded', runId: RunId.make('earlier') } as const
const accepted = { _tag: 'InputAccepted', runId, inputId } as const
const withdrawn = { _tag: 'InputWithdrawn', inputId } as const

const withoutSql = Effect.provideService(Statement.CurrentTransformer, () =>
  Effect.die('Expected a resident read'),
)

const start = Effect.forkChild({ startImmediately: true })

test('a resident follower, watcher and input retry use the canonical committed events without SQL', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      const receipt = readInputReceiptEvents(database.filename, thread, inputId)
      const cellId = CellId.make('cell')
      const toolCallId = ToolCallId.make('tool')
      const request = { ...queued, transient: true }

      yield* database.history.watch(thread)

      yield* store.append(thread, ended)

      yield* store.readForRun(thread)

      expect(yield* receipt.pipe(withoutSql)).toEqual([])

      yield* store.appendBatch(thread, [request, withdrawn, accepted])

      yield* store.startCell(thread, { _tag: 'CellStarted', runId, cellId, toolCallId })

      yield* store.append(thread, { _tag: 'RunCancelled', runId })

      yield* store.commitCell(
        thread,
        { _tag: 'CellEnded', runId, cellId, status: 'Completed', checkpoint: 'a'.repeat(64) },
        [],
        new SharedArrayBuffer(4),
      )

      const events = yield* store.readForFollow(thread, 1).pipe(withoutSql)

      expect(events.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6, 7])
      expect(events[1]).not.toHaveProperty('transient')
      expect(events[6]).toMatchObject({ _tag: 'CellEnded', status: 'Interrupted' })
      expect(events[6]).not.toHaveProperty('checkpoint')
      expect((yield* database.history.detail(thread).pipe(withoutSql))?.[6]).toBe(events[6])
      expect((yield* store.readForRun(thread).pipe(withoutSql))[1]).toBe(events[1])

      expect(yield* receipt.pipe(withoutSql)).toMatchObject([
        { _tag: 'InputQueued', sequence: 2 },
        { _tag: 'InputWithdrawn', sequence: 3 },
      ])
    }),
  ))

test('a writer checkout invalidates a receipt before release and never publishes an intermediate snapshot', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      const sql = database.writer.sql
      const receipt = readInputReceiptEvents(database.filename, thread, inputId)

      yield* store.appendBatch(thread, [queued, accepted])

      yield* store.readForRun(thread)

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lease = yield* sql.reserve

          yield* lease.execute(
            'UPDATE thread_events SET payload = ? WHERE sequence = 2',
            [JSON.stringify(withdrawn)],
            undefined,
          )

          expect((yield* receipt)[1]).toMatchObject({ _tag: 'InputWithdrawn', sequence: 2 })
          expect((yield* store.readForRun(thread))[1]).toMatchObject({ _tag: 'InputWithdrawn' })

          yield* lease.execute(
            'UPDATE thread_events SET payload = ? WHERE sequence = 2',
            [JSON.stringify(accepted)],
            undefined,
          )
        }),
      )

      expect((yield* store.read(thread))[1]).toMatchObject({ _tag: 'InputAccepted' })

      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.withTransaction(
            sql`UPDATE thread_events SET payload = ${JSON.stringify(withdrawn)} WHERE sequence = 2`,
          )

          expect((yield* store.readForRun(thread))[1]).toMatchObject({ _tag: 'InputAccepted' })
        }),
      )

      expect((yield* receipt)[1]).toMatchObject({ _tag: 'InputWithdrawn', sequence: 2 })
      expect((yield* store.readForRun(thread))[1]).toMatchObject({ _tag: 'InputWithdrawn' })

      yield* sql`UPDATE thread_events SET payload = ${JSON.stringify(ended)} WHERE sequence = 1`

      expect(yield* receipt).toEqual([])
      expect((yield* store.read(thread))[0]).toMatchObject({ _tag: 'RunEnded' })
    }),
  ))

test('a delayed cold read cannot hide a commit made after its snapshot', () =>
  scenario((store, _, delay) =>
    Effect.gen(function* () {
      yield* store.read(ThreadId.make('other'))

      yield* store.append(thread, ended)

      delay.hold('Query')

      const cold = yield* start(store.read(thread))
      const release = yield* delay.next
      const saved = yield* store.append(thread, queued).pipe(Effect.ensuring(Effect.sync(release)))

      expect(saved.sequence).toBe(2)
      expect(yield* Fiber.join(cold)).toMatchObject([{ _tag: 'RunEnded', sequence: 1 }])

      expect(yield* store.readForRun(thread)).toMatchObject([
        { _tag: 'RunEnded', sequence: 1 },
        { _tag: 'InputQueued', sequence: 2 },
      ])
    }),
  ))

test('a late reader cannot republish an earlier sequence after writer SQL changes its payload', () =>
  scenario((store, database, delay) =>
    Effect.gen(function* () {
      const sql = database.writer.sql
      const read = store.readForRun(thread)

      yield* store.append(thread, queued)

      yield* read

      yield* sql`UPDATE thread_events SET payload = ${JSON.stringify(ended)} WHERE sequence = 1`

      delay.hold('Query')

      const stale = yield* start(read)
      const release = yield* delay.next

      yield* sql`UPDATE thread_events SET payload = ${JSON.stringify(queued)} WHERE sequence = 1`.pipe(
        Effect.ensuring(Effect.sync(release)),
      )

      expect(yield* Fiber.join(stale)).toMatchObject([{ _tag: 'RunEnded' }])

      expect(yield* readInputReceiptEvents(database.filename, thread, inputId)).toMatchObject([
        { _tag: 'InputQueued', sequence: 1 },
      ])

      expect(yield* read).toMatchObject([{ _tag: 'InputQueued', sequence: 1 }])
    }),
  ))

test('a reader started during an interrupted append cannot publish after the next commit', () =>
  scenario((store, database, delay) =>
    Effect.gen(function* () {
      yield* store.append(thread, ended)

      yield* store.readForRun(thread)

      delay.hold('Append')

      const write = yield* start(store.append(thread, queued))
      const acknowledge = yield* delay.next
      const interrupted = yield* start(Fiber.interrupt(write))

      delay.hold('Query')

      const read = yield* start(store.readForRun(thread))
      const release = yield* delay.next

      acknowledge()

      yield* Fiber.join(interrupted)

      yield* store.append(thread, withdrawn).pipe(Effect.ensuring(Effect.sync(release)))

      expect(yield* Fiber.join(read)).toMatchObject([{ _tag: 'RunEnded' }, { _tag: 'InputQueued' }])

      expect(yield* readInputReceiptEvents(database.filename, thread, inputId)).toMatchObject([
        { _tag: 'InputQueued', sequence: 2 },
        { _tag: 'InputWithdrawn', sequence: 3 },
      ])

      expect((yield* store.readForRun(thread))[2]).toMatchObject({ _tag: 'InputWithdrawn' })
    }),
  ))

test.each(['Close', 'Retire'] as const)(
  '%s: losing an append reply discards the older view until a fresh read',
  (how) =>
    scenario((store, database, delay) =>
      Effect.gen(function* () {
        yield* store.append(thread, ended)

        yield* store.readForRun(thread)

        delay.loseAppend(how)

        expect(yield* Effect.flip(store.append(thread, queued))).toMatchObject({
          operation: 'append',
        })

        expect(yield* readInputReceiptEvents(database.filename, thread, inputId)).toMatchObject([
          { _tag: 'InputQueued', sequence: 2 },
        ])

        yield* delay.closed

        const current = yield* store.read(thread)

        expect(current[1]).toMatchObject({ text: 'Review', sequence: 2 })
        expect(yield* store.readForRun(thread).pipe(withoutSql)).toBe(current)
      }),
    ),
)

test('after a cut only complete SQLite input evidence can settle a retry', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      yield* database.history.watch(thread)

      yield* store.appendBatch(thread, [queued, accepted, { _tag: 'RunEnded', runId }])

      yield* store.readForRun(thread)

      yield* store.append(thread, {
        _tag: 'HistoryCompacted',
        runId: RunId.make('later'),
        firstKept: 4,
        reason: 'Trigger',
        summary: 'Reviewed',
        dropped: 0,
        excerpts: [],
      })

      yield* database.history.checkpoint(database.writer.sql, thread)

      const active = yield* store.readForRun(thread).pipe(withoutSql)

      expect(active.map(({ sequence }) => sequence)).toEqual([3, 4])

      expect(yield* readInputReceiptEvents(database.filename, thread, inputId)).toMatchObject([
        { _tag: 'InputQueued', sequence: 1 },
        { _tag: 'InputAccepted', sequence: 2 },
      ])

      const complete = yield* store.readForRun(thread, inputId).pipe(withoutSql)

      expect(complete.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4])

      yield* TestClock.adjust('6 minutes')

      const reloaded = yield* store.readForRun(thread)

      expect(reloaded[0]).not.toBe(active[0])
      expect(reloaded.map(({ sequence }) => sequence)).toEqual([3, 4])
    }),
  ))

test('only successful members of a waiting group advance their own history', () =>
  scenario((store, database, delay) =>
    Effect.gen(function* () {
      const peer = ThreadId.make('peer')
      const cancelled = ThreadId.make('cancelled')

      yield* database.writer.sql`CREATE TRIGGER reject_settlement BEFORE INSERT ON thread_events
        WHEN NEW.thread_id = 'peer' AND NEW.sequence = 3
        BEGIN SELECT RAISE(ABORT, 'rejected'); END`

      const receipt = (id: ThreadId) => readInputReceiptEvents(database.filename, id, inputId)

      yield* receipt(thread)

      for (const id of [thread, peer, cancelled]) {
        yield* store.append(id, ended)

        yield* store.readForRun(id)
      }

      delay.hold('Append')

      const blocking = yield* start(store.append(ThreadId.make('blocking'), ended))
      const release = yield* delay.next
      const first = yield* start(store.appendBatch(thread, [queued, accepted]))
      const second = yield* start(Effect.flip(store.appendBatch(peer, [queued, accepted])))
      const last = yield* start(store.append(cancelled, queued))

      yield* Fiber.interrupt(last)

      const waiting = yield* Effect.all([receipt(thread), receipt(peer)]).pipe(
        Effect.ensuring(Effect.sync(release)),
      )

      yield* Fiber.join(blocking)

      expect(waiting).toEqual([[], []])
      expect(yield* Fiber.join(first)).toMatchObject([{ sequence: 2 }, { sequence: 3 }])
      expect(yield* Fiber.join(second)).toMatchObject({ operation: 'append' })

      expect(yield* receipt(thread).pipe(withoutSql)).toMatchObject([
        { _tag: 'InputQueued', sequence: 2 },
        { _tag: 'InputAccepted', sequence: 3 },
      ])

      expect(yield* receipt(peer)).toEqual([])
      expect(yield* receipt(cancelled)).toEqual([])
      expect(yield* store.read(peer)).toMatchObject([{ _tag: 'RunEnded' }])
      expect(yield* store.read(cancelled)).toMatchObject([{ _tag: 'RunEnded' }])
    }),
  ))

test('an older reader transaction sees its own receipt and cannot displace a newer committed view', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      const receipt = readInputReceiptEvents(database.filename, thread, inputId)

      yield* store.append(thread, queued)

      yield* store.readForRun(thread)

      yield* database.reader.withTransaction(
        Effect.gen(function* () {
          expect(yield* receipt).toMatchObject([{ _tag: 'InputQueued' }])

          yield* store.append(thread, accepted)

          expect(yield* store.readForRun(thread)).toMatchObject([{ _tag: 'InputQueued' }])
          expect(yield* receipt).toMatchObject([{ _tag: 'InputQueued' }])
        }),
      )

      expect((yield* receipt.pipe(withoutSql))[1]).toMatchObject({ _tag: 'InputAccepted' })
    }),
  ))

test('equal IDs in two database scopes keep independent receipts and deletion invalidates only its owner', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      const other = database.filename + '.other'
      const read = readInputReceiptEvents(database.filename, thread, inputId)

      yield* store.append(thread, ended)

      yield* store.readForRun(thread)

      yield* store.append(thread, queued)

      yield* Effect.gen(function* () {
        const second = yield* ThreadStore

        yield* second.append(thread, ended)

        yield* second.readForRun(thread)

        yield* second.append(thread, { ...queued, text: 'Different' })

        yield* database.writer.sql`DELETE FROM thread_events WHERE thread_id = ${thread}`

        const receipt = yield* readInputReceiptEvents(other, thread, inputId).pipe(withoutSql)

        expect(receipt).toMatchObject([{ sequence: 2, text: 'Different' }])
      }).pipe(
        Effect.provide(ThreadStore.sqlite(other)),
        Effect.provide(residentDatabaseWorkers(other)),
      )

      expect(yield* read).toEqual([])
      expect(yield* store.readForRun(thread)).toEqual([])
    }),
  ))

test('a resident answer includes the compressed result only while it ends the history', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      const toolCallId = ToolCallId.make('answer')
      const content = 'Answer'.repeat(2048)
      const receipt = readInputReceiptEvents(database.filename, thread, inputId)

      yield* store.append(thread, ended)

      yield* store.readForRun(thread)

      yield* store.appendBatch(thread, [
        { _tag: 'QuestionAnswered', runId, toolCallId, inputId, text: 'Reply' },
        { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Completed', content } },
      ])

      expect(yield* receipt.pipe(withoutSql)).toMatchObject([
        { _tag: 'QuestionAnswered', sequence: 2 },
        { _tag: 'ToolCallFinished', sequence: 3, outcome: { content } },
      ])

      yield* store.append(thread, { _tag: 'RunEnded', runId })

      expect(yield* receipt.pipe(withoutSql)).toMatchObject([
        { _tag: 'QuestionAnswered', sequence: 2 },
      ])
    }),
  ))

test('the first acknowledgement cannot hide a second commit still awaiting its own reply', () =>
  scenario((store, database, delay) =>
    Effect.gen(function* () {
      yield* store.append(thread, ended)

      yield* store.readForRun(thread)

      delay.hold('Append')

      const first = yield* start(store.append(thread, queued))
      const releaseFirst = yield* delay.next
      const second = yield* start(store.append(thread, accepted))

      releaseFirst()

      delay.hold('Append')

      yield* Fiber.join(first)

      const releaseSecond = yield* delay.next

      const receipt = yield* readInputReceiptEvents(database.filename, thread, inputId).pipe(
        Effect.ensuring(Effect.sync(releaseSecond)),
      )

      yield* Fiber.join(second)

      expect(receipt).toMatchObject([
        { _tag: 'InputQueued', sequence: 2 },
        { _tag: 'InputAccepted', sequence: 3 },
      ])
    }),
  ))

test('losing both the append reply and retirement confirmation keeps reads on SQLite', () =>
  scenario((store, _, delay) =>
    Effect.gen(function* () {
      yield* store.append(thread, ended)

      yield* store.readForRun(thread)

      delay.loseAppend('Unconfirmed')

      yield* Effect.flip(store.append(thread, queued))

      const first = yield* store.readForRun(thread)
      const next = yield* store.readForRun(thread)

      expect(next[1]).toMatchObject({ _tag: 'InputQueued' })
      expect(next[1]).not.toBe(first[1])
    }),
  ))

const openedResumeWait = {
  _tag: 'CommandSessionOpened',
  runId,
  sessionId: 7,
  background: {
    id: 7,
    name: 'build',
    completion: 'resume',
    status: 'running',
    startedAt: 1,
    command: 'bun test',
    lastLine: '',
  },
} as const

test('empty resident backgroundWaits skips SQL until a resume wait, writer SQL, or reader transaction intervenes', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      yield* store.append(thread, ended)

      expect(yield* store.backgroundWaits(thread)).toEqual([])
      expect(yield* store.backgroundWaits(thread).pipe(withoutSql)).toEqual([])

      yield* store.append(thread, openedResumeWait)

      expect(yield* store.backgroundWaits(thread)).toMatchObject([{ id: 7, name: 'build' }])

      yield* store.acknowledgeWait(thread, 7)

      expect(yield* store.backgroundWaits(thread)).toEqual([])
      expect(yield* store.backgroundWaits(thread).pipe(withoutSql)).toEqual([])

      yield* database.writer.sql`
        INSERT INTO background_waits (thread_id, id, run_id, name, ready)
        VALUES (${thread}, 9, ${runId}, 'watch', 0)
      `

      expect(yield* store.backgroundWaits(thread)).toMatchObject([{ id: 9, name: 'watch' }])

      yield* database.reader.withTransaction(
        Effect.gen(function* () {
          expect(yield* store.backgroundWaits(thread)).toMatchObject([{ id: 9, name: 'watch' }])

          yield* store.acknowledgeWait(thread, 9)

          expect(yield* store.backgroundWaits(thread)).toMatchObject([{ id: 9, name: 'watch' }])
        }),
      )

      expect(yield* store.backgroundWaits(thread)).toEqual([])
      expect(yield* store.backgroundWaits(thread).pipe(withoutSql)).toEqual([])

      yield* database.reader.withTransaction(
        Effect.gen(function* () {
          expect(yield* store.backgroundWaits(thread)).toEqual([])

          yield* store.append(thread, openedResumeWait)

          expect(yield* store.backgroundWaits(thread)).toEqual([])
        }),
      )

      expect(yield* store.backgroundWaits(thread)).toMatchObject([{ id: 7, name: 'build' }])

      yield* store.acknowledgeWait(thread, 7)

      expect(yield* store.backgroundWaits(thread)).toEqual([])
      expect(yield* store.backgroundWaits(thread).pipe(withoutSql)).toEqual([])
    }),
  ))

test('a delayed empty backgroundWaits read cannot hide a concurrent resume wait commit', () =>
  scenario((store, _, delay) =>
    Effect.gen(function* () {
      yield* store.append(thread, ended)

      delay.hold('Query')

      const cold = yield* start(store.backgroundWaits(thread))
      const release = yield* delay.next

      yield* store.append(thread, openedResumeWait).pipe(Effect.ensuring(Effect.sync(release)))

      expect(yield* Fiber.join(cold)).toEqual([])
      expect(yield* store.backgroundWaits(thread)).toMatchObject([{ id: 7, name: 'build' }])
    }),
  ))

test('reactivity subscriptions notify active history and task listeners across subscribe and unsubscribe cycles', () =>
  scenario((store, database) =>
    Effect.gen(function* () {
      const seen: Array<string> = []

      yield* store.append(thread, ended)

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* database.subscribeHistory(undefined, () => seen.push('all'))

          yield* database.subscribeHistory(thread, () => seen.push('thread'))

          yield* database.subscribeTasks(() => seen.push('tasks'))

          yield* store.append(thread, {
            _tag: 'TaskDelegated',
            runId,
            toolCallId: ToolCallId.make('call'),
            worker: ThreadId.make('worker'),
            task: 'Check',
          })

          database.notifyHistory(thread)
        }),
      )

      expect(seen).toEqual(['all', 'thread', 'tasks', 'all', 'thread'])

      seen.length = 0

      yield* store.append(thread, ended)

      database.notifyHistory(thread)

      expect(seen).toEqual([])

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* database.subscribeHistory(thread, () => seen.push('outer'))

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* database.subscribeHistory(thread, () => seen.push('inner'))

              yield* store.append(thread, ended)
            }),
          )

          expect(seen.toSorted()).toEqual(['inner', 'outer'])

          seen.length = 0

          yield* store.append(thread, queued)

          expect(seen).toEqual(['outer'])
        }),
      )
    }),
  ))
