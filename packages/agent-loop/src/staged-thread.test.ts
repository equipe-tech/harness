import { expect, test } from 'bun:test'

import { CellId, InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Clock, Deferred, Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'

import type { WorkerResponse } from './database-protocol.ts'
import { stagedThreadScenario as scenario } from './staged-thread.fixture.ts'
import { ThreadStore } from './thread-store.ts'

const id = ThreadId.make('owned')
const runId = RunId.make('r')
const cellId = CellId.make('c')
const toolCallId = ToolCallId.make('call')
const cell = { _tag: 'CellStarted', runId, cellId, toolCallId } as const
const completed = { _tag: 'CellEnded', status: 'Completed', runId, cellId } as const
const accepted = { _tag: 'InputAccepted', runId, inputId: InputId.make('input') } as const
const end = { _tag: 'RunEnded', runId } as const
const cancelled = { _tag: 'RunCancelled', runId } as const
const flag = () => new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)

const outcome = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'preview' },
} as const

test('only the scoped owner sees speculative events and normal reads wait for ordered publication', () =>
  scenario((store, db, storage) =>
    Effect.gen(function* () {
      const committed: Array<number> = []
      const outside = yield* Deferred.make<void>()

      const reader = yield* Effect.forkChild(
        Effect.andThen(Deferred.await(outside), store.readForRun(id)),
      )

      yield* store.own(id, (event) => committed.push(event.sequence))

      yield* store.readForRun(id)

      const waiting = yield* Effect.gen(function* () {
        yield* storage.writer.sql.reserve

        yield* store.stage(id, [accepted])

        yield* store.stage(id, [cell])

        expect((yield* store.readForRun(id)).map((event) => event.sequence)).toEqual([1, 2])

        yield* Deferred.succeed(outside, undefined)

        expect(db.query('SELECT sequence FROM thread_events').values()).toEqual([])
        expect(committed).toEqual([])

        const read = yield* Effect.forkChild(store.read(id), { startImmediately: true })

        expect(read.pollUnsafe()).toBeUndefined()
        expect(reader.pollUnsafe()).toBeUndefined()

        return read
      }).pipe(Effect.scoped)

      for (const outsider of [reader, waiting]) {
        expect((yield* Fiber.join(outsider)).map(({ _tag }) => _tag)).toEqual([
          'InputAccepted',
          'CellStarted',
        ])
      }

      expect(committed).toEqual([1, 2])
      expect(yield* store.settle(id)).toBe(false)
    }),
  ))

test('a rejected flight poisons queued and later writes until recovery rejects discarded references', () =>
  scenario((store, db, storage) =>
    Effect.gen(function* () {
      db.run(
        "CREATE TRIGGER refuse_cell BEFORE INSERT ON thread_events WHEN NEW.sequence = 2 AND json_extract(NEW.payload, '$._tag') = 'CellStarted' BEGIN SELECT RAISE(ABORT, 'refused'); END",
      )

      const observed: Array<string> = []

      yield* store.own(id, ({ _tag }) => observed.push(_tag))

      yield* store.append(id, accepted)

      yield* Effect.gen(function* () {
        yield* storage.writer.sql.reserve

        yield* store.stage(id, [cell])

        yield* Effect.yieldNow

        yield* store.stage(id, [{ _tag: 'ToolCallStarted', runId, toolCallId }, end])
      }).pipe(Effect.scoped)

      const error = yield* Effect.flip(store.settle(id))

      expect(error.operation).toBe('append')
      expect(yield* Effect.flip(store.stage(id, [end]))).toBe(error)
      expect(yield* Effect.flip(store.append(id, end))).toBe(error)
      expect(yield* Effect.flip(store.settle(id))).toBe(error)
      expect((yield* store.read(id)).map(({ _tag }) => _tag)).toEqual(['InputAccepted'])
      expect(observed).toEqual(['InputAccepted'])

      yield* store.recover(id)

      expect((yield* Effect.flip(store.append(id, completed))).operation).toBe('append')
      expect((yield* Effect.flip(store.stage(id, [outcome]))).operation).toBe('append')

      expect(
        (yield* Effect.flip(
          store.stage(id, [
            {
              _tag: 'ToolCallStarted',
              toolCallId: ToolCallId.make('other'),
              runId,
              nested: { cellId, line: 1, name: 'read', arguments: {} },
            },
          ]),
        )).operation,
      ).toBe('append')

      expect((yield* store.append(id, cancelled)).sequence).toBe(2)
      expect(observed).toEqual(['InputAccepted', 'RunCancelled'])
    }),
  ))

test('a lost commit receipt stops writes and recovery reloads the actual committed prefix', () => {
  let lost = false

  return scenario(
    (store) =>
      Effect.gen(function* () {
        yield* store.own(id)

        yield* store.stage(id, [cell])

        expect((yield* Effect.flip(store.settle(id))).operation).toBe('append')
        expect((yield* Effect.flip(store.append(id, end))).operation).toBe('append')

        yield* store.recover(id)

        expect((yield* store.readForRun(id)).map(({ _tag }) => _tag)).toEqual(['CellStarted'])
        expect((yield* store.commitCell(id, completed, [], flag())).sequence).toBe(2)
      }),
    (url, readonly) => {
      const worker = new Worker(url)

      if (!readonly) {
        worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
          if (!lost && event.data._tag === 'Append') {
            lost = true

            event.stopImmediatePropagation()

            worker.terminate()
          }
        })
      }

      return worker
    },
  )
})

test('the writer rebases facts, detects edits and schema drift, and refuses a stale end decision', () =>
  scenario((store, db) =>
    Effect.gen(function* () {
      const observed: Array<number> = []

      yield* store.own(id, ({ sequence }) => observed.push(sequence))

      yield* store.append(id, accepted)

      db.run(
        'INSERT INTO thread_events(thread_id, sequence, recorded_at, payload) VALUES (?, 2, 90, ?)',
        [id, JSON.stringify(cancelled)],
      )

      const predicted = yield* store.stage(id, [cell])

      expect(predicted[0]?.sequence).toBe(2)
      expect(yield* store.settle(id)).toBe(true)
      expect(observed).toEqual([1, 3])

      expect((yield* store.readForRun(id)).map(({ _tag }) => _tag)).toEqual([
        'InputAccepted',
        'RunCancelled',
        'CellStarted',
      ])

      db.run('UPDATE thread_events SET recorded_at = 33 WHERE sequence = 1')

      yield* store.stage(id, [end])

      expect(yield* store.settle(id)).toBe(true)
      expect((yield* store.readForRun(id))[0]?.recordedAt).toBe(33)

      db.run('CREATE TABLE another_schema (id TEXT)')

      expect(yield* store.tryEnd(id, [end])).toBe(false)
      expect(yield* store.settle(id)).toBe(true)
      expect((yield* store.readForRun(id)).map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4])
      expect(observed).toEqual([1, 3, 4])
    }),
  ))

test.each([cancelled, end])(
  'a cell completing behind $_tag is interrupted before and after settlement',
  (stop) =>
    scenario((store, db) =>
      Effect.gen(function* () {
        yield* store.own(id)

        yield* store.stage(id, [accepted, cell, stop])

        const event = yield* store.stageCellEnd(id, completed, [], flag())

        expect(event.status).toBe('Interrupted')

        yield* store.settle(id)

        expect(
          db
            .query("SELECT json_extract(payload,'$.status') FROM thread_events WHERE sequence = 4")
            .values(),
        ).toEqual([['Interrupted']])
      }),
    ),
)

test('a stop after a staged completion does not change the status that the run was given', () =>
  scenario((store, _db, storage) =>
    Effect.gen(function* () {
      yield* store.own(id)

      yield* store.appendBatch(id, [accepted, cell])

      yield* Effect.gen(function* () {
        yield* storage.writer.sql.reserve

        const stop = flag()

        expect(yield* store.stageCellEnd(id, completed, [], stop)).toMatchObject(completed)

        Atomics.store(new Int32Array(stop), 0, 1)
      }).pipe(Effect.scoped)

      expect(yield* store.settle(id)).toBe(false)
      expect((yield* store.read(id)).at(-1)).toMatchObject(completed)
    }),
  ))

test('a foreign append between staged facts and a conditional suffix keeps only the rebased facts and their output', () =>
  scenario((store, db) =>
    Effect.gen(function* () {
      const observed: Array<string> = []

      yield* store.own(id, (event) => observed.push(event._tag + ':' + event.sequence))

      yield* store.append(id, accepted)

      yield* store.stage(id, [outcome], {
        bytes: new TextEncoder().encode('saved'),
        partial: false,
      })

      db.run(
        'INSERT INTO thread_events(thread_id, sequence, recorded_at, payload) VALUES (?, 2, 90, ?)',
        [id, JSON.stringify(cancelled)],
      )

      expect(yield* store.tryEnd(id, [end])).toBe(false)
      expect(yield* store.settle(id)).toBe(true)
      expect(observed).toEqual(['InputAccepted:1', 'ToolCallFinished:3'])
      expect(db.query('SELECT sequence FROM thread_output_refs').values()).toEqual([[3]])

      expect((yield* store.readForRun(id)).map(({ _tag }) => _tag)).toEqual([
        'InputAccepted',
        'RunCancelled',
        'ToolCallFinished',
      ])
    }),
  ))

test('a committed end is visible to an independent reader at the first publication of its final facts', () =>
  scenario((store, db) =>
    Effect.gen(function* () {
      const readings: Array<number> = []

      yield* store.own(id, () =>
        readings.push(db.query('SELECT sequence FROM thread_events').values().length),
      )

      yield* store.readForRun(id)

      yield* store.stage(id, [outcome])

      expect(yield* store.tryEnd(id, [end])).toBe(true)
      expect(readings).toEqual([2, 2])

      expect((yield* store.readForRun(id)).map(({ _tag }) => _tag)).toEqual([
        'ToolCallFinished',
        'RunEnded',
      ])
    }),
  ))

test('declining a stale conditional end does not stop a subsequent cell', () =>
  scenario((store, db) =>
    Effect.gen(function* () {
      yield* store.own(id)

      yield* store.append(id, accepted)

      db.run('CREATE TABLE changed (id TEXT)')

      expect(yield* store.tryEnd(id, [end])).toBe(false)

      yield* store.readForRun(id)

      yield* store.stageCellStart(id, cell)

      const result = yield* store.stageCellEnd(id, completed, [], flag())

      expect(result.status).toBe('Completed')
      expect(yield* store.settle(id)).toBe(false)
    }),
  ))

test('cell writes invalidate the resident values and a durable start returns the saved snapshot', () =>
  scenario((store, db) =>
    Effect.gen(function* () {
      yield* store.own(id)

      yield* store.append(id, accepted)

      expect((yield* store.stageCellStart(id, cell)).snapshot).toEqual([])

      yield* store.stageCellEnd(id, completed, [['answer', '42']], flag())

      expect(db.query('SELECT entries FROM thread_cell_values').values()).toEqual([
        ['[["answer","42"]]'],
      ])

      const next = yield* store.stageCellStart(id, { ...cell, cellId: CellId.make('second') })

      expect(next.snapshot).toEqual([['answer', '42']])

      yield* store.startCell(id, { ...cell, cellId: CellId.make('third') })

      expect(db.query('SELECT MAX(sequence) FROM thread_events').values()).toEqual([[5]])
    }),
  ))

test('scope release drains pending events with independent timestamps and output links', () =>
  scenario((store, db, storage) =>
    Effect.gen(function* () {
      const clock = yield* TestClock.make()
      const output = { bytes: new TextEncoder().encode('retained'), partial: false }

      yield* Effect.gen(function* () {
        yield* store.own(id)

        yield* store.readForRun(id)

        yield* Effect.gen(function* () {
          yield* storage.writer.sql.reserve

          yield* clock.setTime(30)

          yield* store.stage(id, [accepted])

          yield* clock.setTime(50)

          yield* store.stage(id, [outcome], output)

          yield* clock.setTime(70)

          yield* store.stage(id, [end])
        }).pipe(Effect.scoped)
      }).pipe(Effect.scoped, Effect.provideService(Clock.Clock, clock))

      expect(yield* store.owned(id)).toBe(false)

      expect(
        db.query('SELECT sequence, recorded_at FROM thread_events ORDER BY sequence').values(),
      ).toEqual([
        [1, 30],
        [2, 50],
        [3, 70],
      ])

      expect(db.query('SELECT sequence FROM thread_output_refs').values()).toEqual([[2]])
    }),
  ))

test('confirmed long suffixes keep their event identity in the next validated run', () =>
  scenario((store) =>
    Effect.gen(function* () {
      yield* store.append(id, accepted)

      const confirmed: Array<ThreadEvent> = []

      const active = yield* Effect.gen(function* () {
        yield* store.own(id, (event) => confirmed.push(event))

        yield* store.readForRun(id)

        for (let index = 0; index < 100; index++) {
          yield* store.stage(id, [outcome])

          yield* store.readForRun(id)
        }

        return yield* store.readForRun(id)
      }).pipe(Effect.scoped)

      const events = yield* store.readForRun(id)

      expect(events.at(-1)?.sequence).toBe(101)
      expect(events.at(-1)).toBe(confirmed[99])
      expect(events).toBe(active)
    }),
  ))

test('a full staging window backpressures producers without blocking settlement', () =>
  scenario((store, db, storage) =>
    Effect.gen(function* () {
      yield* store.own(id)

      yield* store.readForRun(id)

      const waiting = yield* Effect.gen(function* () {
        yield* storage.writer.sql.reserve

        yield* store.stage(
          id,
          Array.from({ length: 256 }, () => outcome),
        )

        const next = yield* Effect.forkChild(store.stage(id, [end]), { startImmediately: true })

        expect(next.pollUnsafe()).toBeUndefined()

        return next
      }).pipe(Effect.scoped)

      const saved = yield* Fiber.join(waiting)

      expect(saved[0]?.sequence).toBe(257)

      yield* store.settle(id)

      expect(db.query('SELECT COUNT(*) FROM thread_events').values()).toEqual([[257]])

      const oversized = yield* store.stage(
        id,
        Array.from({ length: 257 }, () => outcome),
      )

      expect(oversized.at(-1)?.sequence).toBe(514)
      expect(db.query('SELECT COUNT(*) FROM thread_events').values()).toEqual([[514]])
    }),
  ))

test('unowned server threads persist before returning from stage', () =>
  scenario((store, db) =>
    Effect.gen(function* () {
      const owned = yield* store.owned(id)

      expect(owned).toBe(false)

      yield* store.stage(id, [accepted])

      expect(db.query('SELECT sequence FROM thread_events').values()).toEqual([[1]])
    }),
  ))

test('without ownership or database workers staging remains an awaited append', async () => {
  const tags = await ThreadStore.use((store) =>
    Effect.gen(function* () {
      expect(yield* store.own(id)).toBe(false)

      yield* store.stage(id, [accepted])

      return (yield* store.read(id)).map(({ _tag }) => _tag)
    }),
  ).pipe(Effect.scoped, Effect.provide(ThreadStore.sqlite(':memory:')), Effect.runPromise)

  expect(tags).toEqual(['InputAccepted'])
})
