import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { Effect, Fiber } from 'effect'

import { stagedThreadScenario } from './staged-thread.fixture.ts'
import { ThreadStore } from './thread-store.ts'

const id = ThreadId.make('owner')
const runId = RunId.make('current')
const other = RunId.make('other')
const toolCallId = ToolCallId.make('worker')
const accepted = { _tag: 'InputAccepted', runId, inputId: InputId.make('input') } as const
const finish = { _tag: 'RunEnded', runId } as const
const task = { _tag: 'TaskFinished', runId, toolCallId } as const

const reply = {
  _tag: 'ToolCallFinished',
  runId,
  toolCallId,
  outcome: { _tag: 'Completed', content: 'preview' },
} as const

const output = { bytes: Buffer.from('original'), partial: false }

test('inline guards require an accepted run and cannot reopen it with a later task event', () =>
  Effect.gen(function* () {
    const store = yield* ThreadStore

    yield* store.append(id, task)

    expect(yield* store.isRunActive(id, runId)).toBe(false)
    expect(yield* store.appendBatch(id, [finish], undefined, runId)).toEqual([])

    yield* store.append(id, accepted)

    expect(yield* store.isRunActive(id, runId)).toBe(true)
    expect(yield* store.isRunActive(id, other)).toBe(false)

    expect(yield* store.appendBatch(id, [task, finish], undefined, runId)).toMatchObject([
      { sequence: 3 },
      { sequence: 4 },
    ])

    yield* store.append(id, task)

    expect(yield* store.isRunActive(id, runId)).toBe(false)
    expect(yield* store.appendBatch(id, [task, reply], output, runId)).toEqual([])
    expect((yield* store.read(id)).map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5])
  }).pipe(Effect.provide(ThreadStore.sqlite(':memory:')), Effect.runPromise))

test('an owner drains earlier facts and never publishes a guarded reply over an external cancellation', () =>
  stagedThreadScenario((store, db) =>
    Effect.gen(function* () {
      const published: Array<number> = []

      yield* store.own(id, (event) => published.push(event.sequence))

      yield* store.stage(id, [accepted])

      expect(yield* store.appendBatch(id, [task, reply], output, runId)).toMatchObject([
        { sequence: 2 },
        { sequence: 3 },
      ])

      expect(yield* store.isRunActive(id, runId)).toBe(true)

      db.run('INSERT INTO thread_events(thread_id, sequence, payload) VALUES (?, 4, ?)', [
        id,
        JSON.stringify({ _tag: 'RunCancelled', runId }),
      ])

      expect(yield* store.isRunActive(id, runId)).toBe(false)
      expect(yield* store.appendBatch(id, [task, reply], output, runId)).toEqual([])
      expect(published).toEqual([1, 2, 3])

      expect((yield* store.readForRun(id)).map((event) => event._tag)).toEqual([
        'InputAccepted',
        'TaskFinished',
        'ToolCallFinished',
        'RunCancelled',
      ])

      expect(db.query('SELECT sequence FROM thread_output_refs').values()).toEqual([[3]])
    }),
  ))

test('guarded peers check cancellation at writer checkout and notify only for saved rows', () =>
  stagedThreadScenario((store, db, storage) =>
    Effect.gen(function* () {
      const peer = ThreadId.make('peer')
      const history: Array<unknown> = []
      const tasks: Array<string> = []

      yield* store.append(id, accepted)

      yield* store.append(peer, accepted)

      yield* storage.subscribeHistory(undefined, () =>
        history.push(db.query('SELECT thread_id, sequence FROM thread_output_refs').values()),
      )

      yield* storage.subscribeTasks(() => tasks.push('task'))

      const pending = yield* Effect.gen(function* () {
        yield* storage.writer.sql.reserve

        const writes = yield* Effect.forEach([id, peer], (thread) =>
          Effect.forkChild(store.appendBatch(thread, [task, reply], output, runId), {
            startImmediately: true,
          }),
        )

        db.run('INSERT INTO thread_events(thread_id, sequence, payload) VALUES (?, 2, ?)', [
          id,
          JSON.stringify({ _tag: 'RunCancelled', runId }),
        ])

        return writes
      }).pipe(Effect.scoped)

      expect(yield* Fiber.joinAll(pending)).toMatchObject([[], [{ sequence: 2 }, { sequence: 3 }]])
      expect(history).toEqual([[['peer', 3]]])
      expect(tasks).toEqual(['task'])
      expect(db.query('SELECT thread_id FROM thread_tool_outputs').values()).toEqual([['peer']])

      expect((yield* store.read(id)).map((event) => event._tag)).toEqual([
        'InputAccepted',
        'RunCancelled',
      ])
    }),
  ))

test('a guarded batch uses the borrowed writer and defers its notifications to the outer commit', () =>
  stagedThreadScenario((store, db, storage) =>
    Effect.gen(function* () {
      const { sql } = storage.writer
      const changes: Array<string> = []

      yield* storage.subscribeHistory(id, () => changes.push('history'))

      yield* storage.subscribeTasks(() => changes.push('tasks'))

      const write = Effect.gen(function* () {
        yield* sql`INSERT INTO thread_events(thread_id, sequence, payload)
          VALUES (${id}, 1, ${JSON.stringify(accepted)})`

        expect(yield* store.isRunActive(id, runId)).toBe(true)
        expect(yield* store.appendBatch(id, [task, reply], output, runId)).toHaveLength(2)
        expect(changes).toEqual([])
      })

      yield* Effect.flip(sql.withTransaction(Effect.andThen(write, Effect.fail('rollback'))))

      expect(changes).toEqual([])
      expect(db.query('SELECT sequence FROM thread_events').values()).toEqual([])
      expect(db.query('SELECT sequence FROM thread_output_refs').values()).toEqual([])
      expect(db.query('SELECT thread_id FROM thread_tool_outputs').values()).toEqual([])

      yield* sql.withTransaction(write)

      expect(changes).toEqual(['history', 'tasks'])
      expect(db.query('SELECT sequence FROM thread_output_refs').values()).toEqual([[3]])
    }),
  ))

test('a borrowed writer cannot publish a staged run end from a rolled back transaction', () =>
  stagedThreadScenario((store, _db, storage) =>
    Effect.gen(function* () {
      const { sql } = storage.writer
      const published: Array<number> = []

      yield* store.own(id, (event) => published.push(event.sequence))

      yield* store.append(id, accepted)

      const write = Effect.gen(function* () {
        expect(yield* store.appendBatch(id, [finish], undefined, runId)).toHaveLength(1)
        expect(yield* store.isRunActive(id, runId)).toBe(false)
        expect(published).toEqual([1])
      })

      yield* Effect.flip(sql.withTransaction(Effect.andThen(write, Effect.fail('rollback'))))

      expect(yield* store.isRunActive(id, runId)).toBe(true)
      expect(published).toEqual([1])

      yield* sql.withTransaction(write)

      expect(published).toEqual([1, 2])

      expect((yield* store.readForRun(id)).map((event) => event._tag)).toEqual([
        'InputAccepted',
        'RunEnded',
      ])
    }),
  ))
