import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { resetRoomBudget, roomBudget, setRoomBudget } from '@harness/agent-loop/room-wakes'
import type { RoomId, ThreadId } from '@harness/contracts/ids'
import { Clock, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'

import { withSignals } from './board-signals.fixture.ts'
import { pendingBoardSignals } from './board-signals.ts'

const history = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  room: RoomId,
  author: ThreadId,
  listener: ThreadId,
  count: number,
  start = 100,
) {
  const now = yield* Clock.currentTimeMillis

  yield* sql`
    WITH RECURSIVE previous(id) AS (
      SELECT ${start} UNION ALL SELECT id+1 FROM previous WHERE id<${start + count - 1}
    )
    INSERT INTO room_wakes(thread_id, id, room, author, sequence, woken_at)
      SELECT ${listener}, id, ${room}, ${author}, id, ${now} FROM previous
  `
})

test('a late registration keeps the original actor and respects recent uncounted wakes only in that direction', () =>
  withSignals(({ sql, room, source, target, plan, review, register, create, mutate, admit }) =>
    Effect.gen(function* () {
      const task = yield* create()

      yield* mutate(
        { _tag: 'Edit', task, version: 1, title: 'Compile all', reason: 'Scope' },
        review,
      )

      const other = yield* create([], review)

      yield* history(sql, room, source, target, 20)

      yield* resetRoomBudget(sql, room, 0)

      const blocked = yield* register(7, { until: 'Ready', task })
      const reverse = yield* register(8, { until: 'Ready', task: other }, plan)

      expect(yield* pendingBoardSignals(sql)).toEqual([reverse])

      expect(yield* admit(reverse.operation)).toEqual({
        until: 'Ready',
        task: other,
        cause: 'Ready',
        revision: 5,
      })

      expect((yield* roomBudget(sql, room)).used).toBe(1)

      yield* TestClock.adjust('5 minutes')

      yield* resetRoomBudget(sql, room, 300_000)

      expect(yield* sql`SELECT 1 FROM room_wakes`).toEqual([])
      expect(yield* admit(blocked.operation)).toBeUndefined()
    }),
  ))

test('an action at the pair limit cannot wake a late listener after the history is pruned', () =>
  withSignals(({ sql, room, source, target, register, create, admit }) =>
    Effect.gen(function* () {
      yield* history(sql, room, source, target, 20)

      const task = yield* create()

      yield* TestClock.adjust('5 minutes')

      yield* resetRoomBudget(sql, room, 300_000)

      const wait = yield* register(7, { until: 'Ready', task })

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(wait.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(0)
    }),
  ))

test('a Room reservation between signal and acceptance permanently blocks that Board cause once', () =>
  withSignals(({ sql, room, source, target, register, create, admit }) =>
    Effect.gen(function* () {
      yield* history(sql, room, source, target, 19)

      const wait = yield* register(7, { until: 'Ready' })
      const task = yield* create()

      yield* history(sql, room, source, target, 1, 7)

      expect(yield* pendingBoardSignals(sql)).toEqual([wait])
      expect(yield* admit(wait.operation)).toBeUndefined()
      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect((yield* roomBudget(sql, room)).used).toBe(20)

      yield* TestClock.adjust('5 minutes')

      yield* resetRoomBudget(sql, room, 300_000)

      expect(yield* admit(wait.operation)).toBeUndefined()

      const next = yield* create()

      expect(yield* admit(wait.operation)).toEqual({
        until: 'Ready',
        task: next,
        cause: 'Ready',
        revision: 4,
      })

      const retry = yield* register(8, { until: 'Ready', task })

      expect(yield* admit(retry.operation)).toBeUndefined()
    }),
  ))

test('a pair block at admission covers all tasks and condition kinds released by that revision', () =>
  withSignals(({ sql, room, source, target, register, create, claim, mutate, admit }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const dependent = yield* create([task])
      const attempt = yield* claim(task)
      const ready = yield* register(7, { until: 'Ready', task: dependent })

      yield* mutate({ _tag: 'Complete', task, attempt, result: 'Done', evidence: 'Log' })

      yield* history(sql, room, source, target, 20)

      expect(yield* admit(ready.operation)).toBeUndefined()

      yield* sql`UPDATE board_waits SET state='Cancelled' WHERE operation=${ready.operation}`

      yield* TestClock.adjust('5 minutes')

      yield* resetRoomBudget(sql, room, 300_000)

      const help = yield* register(8, { until: 'Help', task })

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(help.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(0)
    }),
  ))

test('the twentieth wake on the Board blocks only subsequent posts in the same pair window', () =>
  withSignals(({ sql, room, source, target, register, create, admit, post }) =>
    Effect.gen(function* () {
      yield* history(sql, room, source, target, 19)

      const task = yield* create()
      const wait = yield* register(7, { until: 'Ready' })

      expect(yield* admit(wait.operation)).toEqual({
        until: 'Ready',
        task,
        cause: 'Ready',
        revision: 3,
      })

      yield* resetRoomBudget(sql, room, 0)

      yield* post('Needs review')

      expect(yield* sql`SELECT thread_id, sequence FROM room_blocked`.values).toEqual([[target, 1]])

      yield* TestClock.adjust('5 minutes')

      yield* post('Ready again')

      expect(yield* sql`SELECT sequence FROM room_unread ORDER BY sequence`.values).toEqual([
        [1],
        [2],
      ])

      expect(yield* sql`SELECT thread_id, sequence FROM room_blocked`.values).toEqual([[target, 1]])
    }),
  ))

test('a Room reservation consumes the last shared slot and a watch refund never removes a Board charge', () =>
  withSignals(({ sql, room, source, target, review, register, create, admit }) =>
    Effect.gen(function* () {
      yield* history(sql, room, target, source, 31)

      const watches = savedWatches(sql)

      const save = watches.save({
        threadId: target,
        runId: review('room').runId,
        id: 7,
        name: 'Room',
        watch: { startedAt: 0, deadline: 100, target: { kind: 'room', room, until: 'post' } },
      })

      yield* save

      const task = yield* create()
      const wait = yield* register(7, { until: 'Ready' })

      yield* history(sql, room, source, target, 1, 7)

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(wait.operation)).toBeUndefined()

      yield* watches.cancel(target, 7)

      expect(yield* pendingBoardSignals(sql)).toEqual([wait])

      expect(yield* admit(wait.operation)).toEqual({
        until: 'Ready',
        task,
        cause: 'Ready',
        revision: 3,
      })

      yield* save

      yield* watches.cancel(target, 7)

      expect((yield* roomBudget(sql, room)).used).toBe(32)

      expect(yield* sql`SELECT id, cause FROM room_wakes WHERE thread_id=${target}`.values).toEqual(
        [[-7, 'Board']],
      )
    }),
  ))

test('a reset releases exhausted waits once but cannot extend a fixed autonomous deadline', () =>
  withSignals(({ sql, project, group, room, source, target, register, create, admit }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const wait = yield* register(7, { until: 'Ready' })

      yield* history(sql, room, target, source, 32)

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(wait.operation)).toBeUndefined()

      yield* setRoomBudget(
        sql,
        { project, group },
        {
          _tag: 'SetBudget',
          room,
          budget: { preset: 'autonomous', hours: 1 },
        },
      )

      expect(yield* pendingBoardSignals(sql)).toEqual([wait])

      yield* TestClock.adjust('1 hour')

      yield* resetRoomBudget(sql, room, 3_600_000)

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(wait.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(0)

      yield* setRoomBudget(
        sql,
        { project, group },
        {
          _tag: 'SetBudget',
          room,
          budget: { preset: 'interactive' },
        },
      )

      expect(yield* admit(wait.operation)).toEqual({
        until: 'Ready',
        task,
        cause: 'Ready',
        revision: 3,
      })

      expect(yield* admit(wait.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(1)
    }),
  ))

test.each([
  ['mutation', 'Cancelled'],
  ['admission', 'Waiting'],
])(
  'a permanent pair block at %s retires a completed Help target and leaves the listener claim with its owner',
  (stage, initial) =>
    withSignals(({ sql, room, source, target, register, create, claim, mutate, review, admit }) =>
      Effect.gen(function* () {
        const task = yield* create()
        const other = yield* create()

        yield* claim(other, review)

        const attempt = yield* claim(task)
        const wait = yield* register(7, { until: 'Help', task })

        if (stage === 'mutation') {
          yield* history(sql, room, source, target, 20)
        }

        yield* mutate({ _tag: 'Complete', task, attempt, result: 'Done', evidence: 'Log' })

        if (stage === 'admission') {
          yield* history(sql, room, source, target, 20)
        }

        const before = yield* sql`SELECT state FROM board_waits WHERE operation=${wait.operation}`
          .values

        expect(before).toEqual([[initial]])
        expect(yield* admit(wait.operation)).toBeUndefined()

        expect(
          yield* sql`SELECT state FROM board_waits WHERE operation=${wait.operation}`.values,
        ).toEqual([['Cancelled']])

        expect(
          yield* sql`SELECT json_extract(body,'$.state._tag') FROM board_tasks WHERE id=${other}`
            .values,
        ).toEqual([['Claimed']])

        expect((yield* roomBudget(sql, room)).used).toBe(20)
      }),
    ),
)
