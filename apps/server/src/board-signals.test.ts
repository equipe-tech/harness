import { expect, test } from 'bun:test'

import { roomBudget } from '@harness/agent-loop/room-wakes'
import { Deferred, Effect } from 'effect'
import { Statement } from 'effect/sql'

import { suspendedWork, withSignals } from './board-signals.fixture.ts'
import { admitBoardSignal, pendingBoardSignals } from './board-signals.ts'
import { run } from './scenario.test-utils.ts'

const ordered = Effect.fnUntraced(function* <A, B, E, F>(
  first: Effect.Effect<A, E>,
  second: Effect.Effect<B, F>,
) {
  const committed = yield* Deferred.make<void>()

  return yield* Effect.all(
    [
      first.pipe(Effect.ensuring(Deferred.succeed(committed, undefined))),
      Effect.andThen(Deferred.await(committed), second),
    ],
    { concurrency: 2 },
  )
})

test.each(['before', 'after'])(
  'registering %s prerequisite completion signals exactly once without claiming the dependent',
  (order) =>
    withSignals(
      ({ sql, source, review, board, plan, objective, register, create, claim, mutate, room }) =>
        Effect.gen(function* () {
          const task = yield* create()
          const dependent = yield* create(3, [task], review)
          const attempt = yield* claim(4, task)
          const waiting = register(7, { until: 'Ready', task: dependent })

          const finished = mutate(5, {
            _tag: 'Complete',
            task,
            attempt,
            result: 'Done',
            evidence: 'Log',
          })

          const wait =
            order === 'before'
              ? (yield* ordered(waiting, finished))[0]
              : (yield* ordered(finished, waiting))[1]

          yield* mutate(6, { _tag: 'Link', task: dependent, needs: [] }, review)

          expect(yield* pendingBoardSignals(sql)).toEqual([wait])
          expect((yield* roomBudget(sql, room)).used).toBe(0)

          const take = sql.withTransaction(admitBoardSignal(sql, wait.operation))
          const outcomes = yield* Effect.all([take, take], { concurrency: 2 })

          expect(outcomes.filter(Boolean)).toEqual([
            { until: 'Ready', task: dependent, revision: 6 },
          ])

          expect(yield* pendingBoardSignals(sql)).toEqual([])

          expect(yield* board.read(plan('read'), objective)).toMatchObject({
            revision: 7,
            ready: [dependent],
            tasks: [{ state: { _tag: 'Completed' } }, { state: { _tag: 'Open' } }],
          })

          expect(yield* sql`SELECT author, id, cause, sequence FROM room_wakes`).toEqual([
            { author: source, id: -7, cause: 'Board', sequence: 6 },
          ])

          expect(yield* sql`SELECT 1 FROM room_posts`).toEqual([])
          expect(yield* sql`SELECT 1 FROM room_unread`).toEqual([])
        }),
    ),
)

test('one completion can signal Ready for each released task and Help for the completed task', () =>
  withSignals(({ sql, room, register, create, claim, mutate, admit }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const first = yield* create(3, [task])
      const second = yield* create(4, [task])
      const attempt = yield* claim(5, task)
      const ready = yield* register(7, { until: 'Ready', task: first })

      yield* mutate(6, { _tag: 'Complete', task, attempt, result: 'Done', evidence: 'Build' })

      expect(yield* admit(ready.operation)).toEqual({ until: 'Ready', task: first, revision: 7 })

      const help = yield* register(8, { until: 'Help', task })

      expect(yield* pendingBoardSignals(sql)).toEqual([help])
      expect(yield* admit(help.operation)).toEqual({ until: 'Help', task, revision: 7 })

      const next = yield* register(9, { until: 'Ready', task: second })

      expect(yield* admit(next.operation)).toEqual({ until: 'Ready', task: second, revision: 7 })

      const repeated = yield* register(10, { until: 'Ready', task: first })

      expect(yield* admit(repeated.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(3)
    }),
  ))

test('a broad wait spends one charge when two tasks become ready in the same revision', () =>
  withSignals(({ sql, room, register, create, claim, mutate, admit }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const first = yield* create(3, [task])
      const second = yield* create(4, [task])
      const attempt = yield* claim(5, task)
      const ready = yield* register(7, { until: 'Ready' })

      yield* mutate(6, { _tag: 'Complete', task, attempt, result: 'Done', evidence: 'Build' })

      expect(yield* pendingBoardSignals(sql)).toEqual([ready])

      const signal = yield* Effect.fromNullishOr(yield* admit(ready.operation))

      expect(signal).toMatchObject({ until: 'Ready', revision: 7 })
      expect([first, second]).toContain(yield* Effect.fromNullishOr(signal.task))
      expect(yield* admit(ready.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(1)

      const remaining = signal.task === first ? second : first
      const next = yield* register(8, { until: 'Ready' })

      expect(yield* admit(next.operation)).toEqual({ until: 'Ready', task: remaining, revision: 7 })
      expect((yield* roomBudget(sql, room)).used).toBe(2)
    }),
  ))

test('a resolution offers both Help and Ready for the same task without rearming either', () =>
  withSignals(({ sql, room, register, create, claim, mutate, admit }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const attempt = yield* claim(3, task)

      yield* mutate(4, { _tag: 'Block', task, attempt, reason: 'Missing key' })

      const help = yield* register(7, { until: 'Help', task })

      yield* mutate(5, { _tag: 'Resolve', task, resolution: 'New key' })

      expect(yield* admit(help.operation)).toEqual({ until: 'Help', task, revision: 6 })

      const ready = yield* register(8, { until: 'Ready', task })

      expect(yield* admit(ready.operation)).toEqual({ until: 'Ready', task, revision: 6 })

      const repeated = yield* register(9, { until: 'Help', task })

      expect(yield* admit(repeated.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(2)
    }),
  ))

test('a departing listener loses its own wake without erasing its published completion for peers', () =>
  withSignals(
    ({ sql, target, plan, review, policy, project, register, create, claim, mutate, admit }) =>
      Effect.gen(function* () {
        const task = yield* create()
        const attempt = yield* claim(3, task, review)
        const result = yield* register(7, { until: 'Help', task }, plan)

        yield* mutate(
          4,
          { _tag: 'Complete', task, attempt, result: 'Done', evidence: 'Log' },
          review,
        )

        const other = yield* create(5)
        const departing = yield* register(8, { until: 'Ready', task: other })

        expect(yield* pendingBoardSignals(sql)).toHaveLength(2)

        yield* policy.group({ action: 'remove', project, threads: [target] })

        expect(yield* pendingBoardSignals(sql)).toEqual([result])
        expect(yield* admit(departing.operation)).toBeUndefined()
        expect(yield* admit(result.operation)).toEqual({ until: 'Help', task, revision: 5 })
        expect(yield* sql`SELECT author, sequence FROM room_wakes`.values).toEqual([[target, 5]])
      }),
  ))

test('a stale ready signal spends nothing and release offers a fresh cause but not a rewait loop', () =>
  withSignals(({ sql, room, register, create, claim, mutate, admit, review }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const wait = yield* register(7, { until: 'Ready' })

      expect(yield* pendingBoardSignals(sql)).toEqual([wait])

      const attempt = yield* claim(3, task)

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(wait.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(0)

      yield* mutate(4, { _tag: 'Release', task, attempt })

      expect(yield* admit(wait.operation)).toEqual({ until: 'Ready', task, revision: 5 })

      yield* mutate(5, { _tag: 'Link', task, needs: [] }, review)

      const retry = yield* register(8, { until: 'Ready', task })

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(retry.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(1)
    }),
  ))

test('a pause holds all ready work while cancellation retires only the old registration', () =>
  withSignals(({ sql, register, create, claim, admit }) =>
    Effect.gen(function* () {
      const first = yield* create()
      const second = yield* create(3)
      const initial = yield* register(7, { until: 'Ready' })

      expect(yield* pendingBoardSignals(sql)).toEqual([initial])

      yield* sql`UPDATE board_objectives SET paused=1`

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(initial.operation)).toBeUndefined()

      yield* sql`UPDATE board_objectives SET paused=0`

      expect(yield* pendingBoardSignals(sql)).toEqual([initial])

      yield* sql`UPDATE board_waits SET state='Cancelled' WHERE operation=${initial.operation}`

      const later = yield* register(8, { until: 'Ready' })

      yield* claim(4, first)

      expect(yield* pendingBoardSignals(sql)).toEqual([later])
      expect(yield* admit(initial.operation)).toBeUndefined()
      expect(yield* admit(later.operation)).toEqual({ until: 'Ready', task: second, revision: 4 })
    }),
  ))

test('Help without a target follows a current block from another member, not its own or a stale one', () =>
  withSignals(({ sql, register, create, claim, mutate, admit, plan }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const attempt = yield* claim(3, task)

      yield* mutate(4, { _tag: 'Block', task, attempt, reason: 'Missing data' })

      const help = yield* register(7, { until: 'Help' })
      const own = yield* register(8, { until: 'Help' }, plan)

      expect(yield* pendingBoardSignals(sql)).toEqual([help])
      expect(yield* admit(own.operation)).toBeUndefined()

      yield* mutate(5, { _tag: 'Resolve', task, resolution: 'Restored' })

      expect(yield* admit(help.operation)).toBeUndefined()

      const retry = yield* claim(6, task)

      yield* mutate(7, { _tag: 'Block', task, attempt: retry, reason: 'Missing key' })

      expect(yield* admit(help.operation)).toEqual({ until: 'Help', task, revision: 8 })
      expect(yield* pendingBoardSignals(sql)).toEqual([])
    }),
  ))

test('targeted Help ignores speech and obsolete resolutions and preserves a separate claim', () =>
  withSignals(
    ({ sql, register, create, claim, mutate, admit, post, review, board, plan, objective }) =>
      Effect.gen(function* () {
        const task = yield* create()
        const other = yield* create(3)
        const held = yield* claim(4, other, review)
        const attempt = yield* claim(5, task)

        yield* mutate(6, { _tag: 'Block', task, attempt, reason: 'Missing key' })

        const help = yield* register(7, { until: 'Help', task }, review, held)

        yield* post('Key restored')

        expect(yield* pendingBoardSignals(sql)).toEqual([])

        yield* mutate(7, { _tag: 'Resolve', task, resolution: 'Restored' })

        expect(yield* pendingBoardSignals(sql)).toEqual([help])

        const retry = yield* claim(8, task)

        yield* mutate(9, { _tag: 'Block', task, attempt: retry, reason: 'Still missing' })

        expect(yield* admit(help.operation)).toBeUndefined()

        yield* mutate(10, { _tag: 'Resolve', task, resolution: 'New key' })

        expect(yield* admit(help.operation)).toEqual({ until: 'Help', task, revision: 11 })

        const complete = yield* register(8, { until: 'Help', task }, review, held)
        const final = yield* claim(11, task)

        expect(yield* pendingBoardSignals(sql)).toEqual([])

        yield* mutate(12, {
          _tag: 'Complete',
          task,
          attempt: final,
          result: 'Done',
          evidence: 'Log',
        })

        expect(yield* admit(complete.operation)).toEqual({ until: 'Help', task, revision: 13 })

        expect(yield* board.read(plan('read'), objective)).toMatchObject({
          tasks: [{ state: { _tag: 'Completed' } }, { state: { _tag: 'Claimed', attempt: held } }],
        })
      }),
  ))

test.each(['Ready', 'Help'] as const)(
  'completion and retirement of a %s listener with a separate claim share one revision',
  (until) =>
    withSignals((team) =>
      Effect.gen(function* () {
        const { sql, board, objective, plan, review, create, claim, register, mutate } = team
        const task = yield* create()
        const other = yield* create(3)
        const held = yield* claim(4, other, review)
        const attempt = yield* claim(5, task)

        yield* register(7, { until, task }, review, held)

        if (until === 'Help') {
          yield* sql`
            WITH RECURSIVE previous(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM previous WHERE id<20)
            INSERT INTO room_wakes(thread_id,id,room,author,sequence,woken_at)
              SELECT ${team.target},id,${team.room},${team.source},id,0 FROM previous
          `
        }

        const complete = mutate(6, {
          _tag: 'Complete',
          task,
          attempt,
          result: 'Done',
          evidence: 'Log',
        })

        const receipt = yield* complete

        expect(receipt).toEqual({ objective, revision: 7, task })
        expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Cancelled']])

        expect(yield* board.read(plan('read'), objective)).toMatchObject({
          revision: 7,
          tasks: [
            { state: { _tag: 'Completed' } },
            { state: { _tag: 'Suspended', attempt: held } },
          ],
        })

        expect(yield* board.audience(plan('audience'))).toMatchObject({ revision: 7 })

        expect(
          yield* sql`SELECT revision FROM board_signal_causes WHERE task=${task} AND kind='Complete' AND active=1`
            .values,
        ).toEqual([[7]])

        expect(yield* complete).toEqual(receipt)

        yield* create(receipt.revision)

        yield* sql`DELETE FROM board_signal_causes`

        yield* team.reopen()

        const wait = yield* register(8, { until: 'Help', task }, plan)

        expect(yield* team.admit(wait.operation)).toEqual({ until: 'Help', task, revision: 7 })
      }),
    ),
)

const rejectReceipt: Statement.Transformer = (statement, sql) =>
  Effect.succeed(
    statement.compile()[0].includes('INSERT INTO board_operations')
      ? sql`SELECT * FROM missing_receipt`
      : statement,
  )

test('receipt failure rolls approved recovery and its signal back before a retry', () =>
  run(
    Effect.gen(function* () {
      const { register, admit, sql, task, recover, answer, read } = yield* suspendedWork()
      const wait = yield* register(7, { until: 'Ready', task })

      yield* answer()

      const rejected = recover().pipe(
        Effect.provideService(Statement.CurrentTransformer, rejectReceipt),
      )

      expect(yield* Effect.flip(rejected)).toMatchObject({ reason: 'Unavailable' })
      expect(yield* read).toMatchObject({ revision: 6, ready: [] })
      expect(yield* pendingBoardSignals(sql)).toEqual([])

      yield* recover()

      expect(yield* admit(wait.operation)).toEqual({ until: 'Ready', task, revision: 7 })

      const retry = yield* register(8, { until: 'Ready', task })

      yield* recover()

      expect(yield* admit(retry.operation)).toBeUndefined()
      expect(yield* sql`SELECT sequence FROM room_wakes`.values).toEqual([[7]])
    }),
  ))

test('a failed work receipt rolls back the signal and a failed admission rolls back its charge', () =>
  withSignals(({ sql, register, create, board, plan, objective, admit }) =>
    Effect.gen(function* () {
      const wait = yield* register(7, { until: 'Ready' })

      const rejected = create().pipe(
        Effect.provideService(Statement.CurrentTransformer, rejectReceipt),
      )

      expect(yield* Effect.flip(rejected)).toMatchObject({ reason: 'Unavailable' })
      expect(yield* board.read(plan('read'), objective)).toMatchObject({ revision: 2, tasks: [] })
      expect(yield* sql`SELECT 1 FROM board_signals`).toEqual([])

      const task = yield* create()

      const failedAdmission = sql.withTransaction(
        Effect.gen(function* () {
          expect(yield* admitBoardSignal(sql, wait.operation)).toEqual({
            until: 'Ready',
            task,
            revision: 3,
          })

          return yield* Effect.fail('rollback')
        }),
      )

      expect(yield* Effect.flip(failedAdmission)).toBe('rollback')
      expect(yield* sql`SELECT 1 FROM room_wakes`).toEqual([])
      expect(yield* pendingBoardSignals(sql)).toEqual([wait])
      expect(yield* admit(wait.operation)).toEqual({ until: 'Ready', task, revision: 3 })
    }),
  ))

test('the first wait on an older Board restores who completed the prerequisite before a later edit', () =>
  withSignals(({ sql, source, review, register, create, claim, mutate, admit, reopen }) =>
    Effect.gen(function* () {
      const task = yield* create()
      const dependent = yield* create(3, [task], review)
      const attempt = yield* claim(4, task)

      yield* mutate(5, { _tag: 'Complete', task, attempt, result: 'Done', evidence: 'Log' })

      yield* mutate(6, { _tag: 'Link', task: dependent, needs: [] }, review)

      yield* sql`DELETE FROM board_signal_causes`

      yield* reopen()

      const wait = yield* register(7, { until: 'Ready' })

      expect(yield* admit(wait.operation)).toEqual({ until: 'Ready', task: dependent, revision: 6 })
      expect(yield* sql`SELECT author FROM room_wakes`.values).toEqual([[source]])
    }),
  ))
