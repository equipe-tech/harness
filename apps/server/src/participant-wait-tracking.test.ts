import { expect, test } from 'bun:test'

import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Effect, Layer } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  accepted,
  ended,
  fixture,
  queued,
  run,
  runId,
} from '../../../packages/thread-runtime/src/thread-lifecycle.fixture.ts'
import { answer, exchange, resume, secret, waiting } from './participant-view-waits.fixture.ts'
import { fromPeer, startedTests } from './thread-requests.events.fixture.ts'

const tracked = (sql: SqlClient.SqlClient) =>
  sql`SELECT id, run_id AS owner FROM background_wait_continuations ORDER BY id`

const hold = (runId: RunId, id: number): ReadonlyArray<ThreadEventData> => [
  startedTests(runId, id),
  { ...ended, runId, waits: [{ id, runId }] },
]

test('ordinary commands remain resumable without writing exchange history', () =>
  run(
    Effect.gen(function* () {
      const { store, id, filename } = yield* fixture

      const sql = Context.get(
        yield* Layer.build(threadDatabaseReader(filename)),
        SqlClient.SqlClient,
      )

      yield* store.appendBatch(id, [queued, accepted, ...hold(runId, 1)])

      expect(yield* store.backgroundWaits(id)).toMatchObject([{ id: 1, ready: true }])

      const pending = yield* tracked(sql)

      yield* store.appendBatch(id, resume(RunId.make('next')))

      expect(yield* store.backgroundWaits(id)).toEqual([])
      expect([pending, yield* tracked(sql)]).toEqual([[], []])
    }),
  ))

test('private and peer waits never enter a directed exchange, live or after repair', () =>
  run(
    Effect.gen(function* () {
      const { append, read, share, sql, rebuild, takenOver } = yield* waiting
      const peer = RunId.make('peer')
      const privateRun = RunId.make('private')
      const privateId = InputId.make('private')

      yield* append(...fromPeer(InputId.make('peer'), peer), ...hold(peer, 2))

      yield* append(
        { ...queued, inputId: privateId },
        { ...accepted, inputId: privateId, runId: privateRun },
        ...hold(privateRun, 3),
        ...resume(RunId.make('resumed'), secret).slice(0, -1),
        ...hold(RunId.make('resumed'), 4),
      )

      const live = yield* tracked(sql)

      yield* rebuild

      expect([live, yield* tracked(sql)]).toEqual([
        [{ id: 1, owner: runId }],
        [{ id: 1, owner: runId }],
      ])

      expect((yield* read).messages).toEqual(takenOver)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('an upgrade filters old unrelated rows without reviving a cancelled exchange', () =>
  run(
    Effect.gen(function* () {
      const { writer, filename, sql, append, acknowledge, read, cancelled, share } = yield* waiting
      const privateRun = RunId.make('private')

      yield* writer`DROP TRIGGER background_wait_continuations_scope`

      yield* acknowledge

      yield* append(...resume(privateRun, secret).slice(0, -1), ...hold(privateRun, 2))

      expect(yield* tracked(sql)).toEqual([{ id: 2, owner: privateRun }])
      expect((yield* read).messages).toEqual(cancelled)

      yield* Layer.build(ThreadStore.sqlite(filename))

      expect(yield* tracked(sql)).toEqual([])
      expect((yield* read).messages).toEqual(cancelled)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('a report mixed with peer work cannot authorize the next wait', () =>
  run(
    Effect.gen(function* () {
      const { append, sql, rebuild, read, takenOver, share } = yield* waiting
      const peer = RunId.make('peer')
      const next = RunId.make('mixed')
      const inputId = InputId.make('mixed')
      const background = [1, 2].map((id) => ({ id, status: 'completed' as const }))

      yield* append(
        ...fromPeer(InputId.make('peer'), peer),
        ...hold(peer, 2),
        { ...queued, inputId, background },
        { ...accepted, inputId, runId: next },
        ...hold(next, 3),
      )

      expect(yield* tracked(sql)).toEqual([{ id: 1, owner: runId }])

      yield* rebuild

      expect(yield* tracked(sql)).toEqual([{ id: 1, owner: runId }])
      expect((yield* read).messages).toEqual(takenOver)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('one report can settle two owned waits and open a third after a rebuild', () =>
  run(
    Effect.gen(function* () {
      const { read, append, rebuild, share, message } = yield* exchange
      const next = RunId.make('next')
      const inputId = InputId.make('both')
      const background = [1, 2].map((id) => ({ id, status: 'completed' as const }))

      yield* append(
        startedTests(runId, 1),
        startedTests(runId, 2),
        {
          ...ended,
          waits: [
            { id: 1, runId },
            { id: 2, runId },
          ],
        },
        { ...queued, inputId, background },
        { ...accepted, inputId, runId: next },
        answer(next, 'Interim'),
        ...hold(next, 3),
      )

      yield* rebuild

      expect((yield* read).messages).toEqual([{ ...message, state: 'Waiting' }])

      yield* append(...resume(RunId.make('last'), 'Finished', 3))

      expect((yield* read).messages).toEqual([
        { ...message, state: 'Completed', answer: 'Finished' },
      ])

      expect(yield* share).toBe('Finished')
    }),
  ))

test('answering a private question ends tracking before that run can register new waits', () =>
  run(
    Effect.gen(function* () {
      const { sql, append, rebuild, read, takenOver } = yield* exchange
      const toolCallId = ToolCallId.make('private')

      yield* append(
        {
          _tag: 'QuestionAsked',
          runId,
          toolCallId,
          questions: [{ question: secret, field: 'ShortText', options: [] }],
        },
        {
          _tag: 'QuestionAnswered',
          runId,
          toolCallId,
          inputId: InputId.make('answer'),
          text: secret,
        },
        ...hold(runId, 1),
      )

      expect((yield* read).messages).toEqual(takenOver)

      const before = yield* tracked(sql)

      yield* rebuild

      expect([before, yield* tracked(sql)]).toEqual([[], []])
    }),
  ))

test('a withdrawn directed receipt cannot register a wait through a stale admission', () =>
  run(
    Effect.gen(function* () {
      const { sql, conversation, append, rebuild } = yield* exchange
      const stale = InputId.make('withdrawn')
      const later = RunId.make('stale')

      yield* append(
        ended,
        { ...queued, conversation, inputId: stale },
        { _tag: 'InputWithdrawn', inputId: stale },
        { ...accepted, runId: later, inputId: stale },
        ...hold(later, 2),
      )

      const before = yield* tracked(sql)

      yield* rebuild

      expect([before, yield* tracked(sql)]).toEqual([[], []])
    }),
  ))
