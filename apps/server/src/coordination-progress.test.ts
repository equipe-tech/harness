import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'

import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import {
  makeThreadAuthority,
  ThreadCatalog,
  threadCatalogLayer,
} from '@harness/thread-runtime/thread-runtime'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import { seedRoom } from '../../../packages/thread-runtime/src/room-logs.fixture.ts'
import { memberStatuses } from './coordination-progress.ts'
import { deliveryRoom, openDelivery, timed } from './room-delivery.fixture.ts'
import { appendEvents, run, startedInput, threadProject } from './scenario.test-utils.ts'

test('member status follows the latest run without decoding earlier runs', () =>
  run(
    Effect.gen(function* () {
      const { database, source, target, store } = yield* deliveryRoom
      const authority = yield* makeThreadAuthority

      const sql = Context.get(
        yield* Layer.build(threadDatabaseReader(database)),
        SqlClient.SqlClient,
      )

      const members = memberStatuses(sql, authority, source)
      const status = members([target]).pipe(Effect.map(([member]) => member?.status))

      expect(yield* status).toBe('Idle')

      const runId = RunId.make('first')

      yield* store.appendBatch(target, startedInput(InputId.make('start'), runId))

      expect(yield* authority.withOwnership(target, (owner) => owner.trackRun(status))).toBe(
        'Running',
      )

      yield* store.appendBatch(target, [
        {
          _tag: 'QuestionAsked',
          runId,
          toolCallId: ToolCallId.make('ask'),
          questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
        },
      ])

      expect(yield* status).toBe('Waiting')

      yield* store.append(target, { _tag: 'RunCancelled', runId })

      expect(yield* status).toBe('Idle')

      const second = RunId.make('second')

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('next'), second),
        {
          _tag: 'RunEnded',
          runId: second,
          failure: { reason: 'OutputLimitReached', message: 'Incomplete.' },
        },
      ])

      using db = new Database(database)

      db.run(
        `UPDATE thread_events SET payload = '{"_tag":"QuestionAsked"}'
        WHERE thread_id = ? AND sequence = 3`,
        [target],
      )

      expect(yield* status).toBe('Failed')
    }),
  ))

test('delivery sees the current question without decoding earlier runs', () =>
  timed(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { store, target, sql } = room
      const earlier = RunId.make('earlier')

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('start'), earlier),
        { _tag: 'RunEnded', runId: earlier },
        {
          _tag: 'QuestionAsked',
          runId: RunId.make('current'),
          toolCallId: ToolCallId.make('ask'),
          questions: [{ question: 'Which file?', field: 'ShortText', options: [] }],
        },
      ])

      yield* sql`UPDATE thread_events SET payload = '{"_tag":"QuestionAsked"}'
        WHERE thread_id = ${target} AND sequence = 2`

      yield* room.save('Review')

      const delivery = yield* openDelivery(room, yield* room.server())

      yield* Effect.raceFirst(delivery.delayed, delivery.changed)

      expect(yield* room.state('Review')).toEqual({ thread: target, state: 'Question' })
    }),
  ))

test('room members include the running caller and distinguish read results from lifecycle', () =>
  run(
    Effect.gen(function* () {
      const { database, cwd, id: outside } = yield* threadProject
      const catalog = Context.get(yield* Layer.build(threadCatalogLayer(database)), ThreadCatalog)
      const settings = { cwd, model: 'stub', thinking: 'low', speed: 'standard', systemPrompt: '' }
      const a = yield* catalog.create({ ...settings, startId: ThreadId.make('a') })
      const b = yield* catalog.create({ ...settings, startId: ThreadId.make('b') })
      const runId = RunId.make('run')

      yield* appendEvents(database, b, [
        ...startedInput(InputId.make('input'), runId),
        { _tag: 'RunEnded', runId },
      ])

      using db = new Database(database)

      seedRoom(db, cwd, [a, b], 0)

      db.run(`UPDATE threads SET title = 'API', lifecycle = '{"state":"Completed","revision":"v1","at":1}'
        WHERE id = 'b'`)

      const sql = Context.get(
        yield* Layer.build(threadDatabaseReader(database)),
        SqlClient.SqlClient,
      )

      const read = memberStatuses(sql, yield* makeThreadAuthority, a)([a, b, outside])

      const caller = { thread: a, status: 'Running', you: true } satisfies Effect.Success<
        typeof read
      >[number]

      expect(yield* read).toEqual([
        caller,
        { thread: b, title: 'API', status: 'Done', lifecycle: 'Completed' },
      ])

      yield* catalog.markRead(b, 3)

      expect(yield* read).toEqual([
        caller,
        { thread: b, title: 'API', status: 'Idle', lifecycle: 'Completed' },
      ])

      yield* catalog.archives.archive(b, 1)

      expect(yield* read).toEqual([caller])
    }),
  ))
