import { expect, test } from 'bun:test'

import { roomBudget } from '@harness/agent-loop/room-wakes'
import type { BoardTaskId, BoardWait } from '@harness/contracts/board'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect } from 'effect'
import { Statement } from 'effect/sql'

import { suspendedWork, withSignals } from './board-signals.fixture.ts'
import { admitBoardSignal, offerBoardSignals, pendingBoardSignals } from './board-signals.ts'
import { makeBoardChanges, startBoardWakes } from './board-wakes.ts'
import { readOnlyExecution } from './read-only-execution.ts'
import { run, startedInput } from './scenario.test-utils.ts'
import { ended } from './thread-requests.events.fixture.ts'

const heard = (until: BoardWait['until'], task: BoardTaskId, cause: string, revision: number) => ({
  until,
  task,
  cause,
  revision,
})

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

          yield* mutate(
            6,
            { _tag: 'Edit', task: dependent, needs: [], reason: 'Independent' },
            review,
          )

          expect(yield* pendingBoardSignals(sql)).toEqual([wait])
          expect((yield* roomBudget(sql, room)).used).toBe(0)

          const take = sql.withTransaction(admitBoardSignal(sql, wait.operation))
          const outcomes = yield* Effect.all([take, take], { concurrency: 2 })

          expect(outcomes.filter(Boolean)).toEqual([heard('Ready', dependent, 'Ready', 6)])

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

      expect(yield* admit(ready.operation)).toEqual(heard('Ready', first, 'Ready', 7))

      const help = yield* register(8, { until: 'Help', task })

      expect(yield* pendingBoardSignals(sql)).toEqual([help])
      expect(yield* admit(help.operation)).toEqual(heard('Help', task, 'Complete', 7))

      const next = yield* register(9, { until: 'Ready', task: second })

      expect(yield* admit(next.operation)).toEqual(heard('Ready', second, 'Ready', 7))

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

      expect(yield* admit(next.operation)).toEqual(heard('Ready', remaining, 'Ready', 7))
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

      expect(yield* admit(help.operation)).toEqual(heard('Help', task, 'Resolution', 6))

      const ready = yield* register(8, { until: 'Ready', task })

      expect(yield* admit(ready.operation)).toEqual(heard('Ready', task, 'Ready', 6))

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
        expect(yield* admit(result.operation)).toEqual(heard('Help', task, 'Complete', 5))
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

      expect(yield* admit(wait.operation)).toEqual(heard('Ready', task, 'Ready', 5))

      yield* mutate(5, { _tag: 'Edit', task, needs: [], reason: 'Still independent' }, review)

      const retry = yield* register(8, { until: 'Ready', task })

      expect(yield* pendingBoardSignals(sql)).toEqual([])
      expect(yield* admit(retry.operation)).toBeUndefined()
      expect((yield* roomBudget(sql, room)).used).toBe(1)
    }),
  ))

test('cancellation retires only the old registration', () =>
  withSignals(({ sql, register, create, claim, admit }) =>
    Effect.gen(function* () {
      const first = yield* create()
      const second = yield* create(3)
      const initial = yield* register(7, { until: 'Ready' })

      expect(yield* pendingBoardSignals(sql)).toEqual([initial])

      yield* sql`UPDATE board_waits SET state='Cancelled' WHERE operation=${initial.operation}`

      const later = yield* register(8, { until: 'Ready' })

      yield* claim(4, first)

      expect(yield* pendingBoardSignals(sql)).toEqual([later])
      expect(yield* admit(initial.operation)).toBeUndefined()
      expect(yield* admit(later.operation)).toEqual(heard('Ready', second, 'Ready', 4))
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

      expect(yield* admit(help.operation)).toEqual(heard('Help', task, 'Block', 8))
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

        const help = yield* register(7, { until: 'Help', task })

        yield* post('Key restored')

        expect(yield* pendingBoardSignals(sql)).toEqual([])

        yield* mutate(7, { _tag: 'Resolve', task, resolution: 'Restored' })

        expect(yield* pendingBoardSignals(sql)).toEqual([help])

        const retry = yield* claim(8, task)

        yield* mutate(9, { _tag: 'Block', task, attempt: retry, reason: 'Still missing' })

        expect(yield* admit(help.operation)).toBeUndefined()

        yield* mutate(10, { _tag: 'Resolve', task, resolution: 'New key' })

        expect(yield* admit(help.operation)).toEqual(heard('Help', task, 'Resolution', 11))

        const complete = yield* register(8, { until: 'Help', task })
        const final = yield* claim(11, task)

        expect(yield* pendingBoardSignals(sql)).toEqual([])

        yield* mutate(12, {
          _tag: 'Complete',
          task,
          attempt: final,
          result: 'Done',
          evidence: 'Log',
        })

        expect(yield* admit(complete.operation)).toEqual(heard('Help', task, 'Complete', 13))

        expect(yield* board.read(plan('read'), objective)).toMatchObject({
          tasks: [{ state: { _tag: 'Completed' } }, { state: { _tag: 'Claimed', attempt: held } }],
        })
      }),
  ))

test.each(['Ready', 'Help'] as const)(
  'completion retires a %s listener without turns left in the same revision and keeps its own claim',
  (until) =>
    withSignals((team) =>
      Effect.gen(function* () {
        const { sql, board, objective, plan, review, create, claim, register, mutate } = team
        const task = yield* create()
        const other = yield* create(3)
        const held = yield* claim(4, other, review)
        const attempt = yield* claim(5, task)

        yield* register(7, { until, task })

        yield* sql`
          WITH RECURSIVE previous(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM previous WHERE id<20)
          INSERT INTO room_wakes(thread_id,id,room,author,sequence,woken_at)
            SELECT ${team.target},id,${team.room},${team.source},id,0 FROM previous
        `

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
          tasks: [{ state: { _tag: 'Completed' } }, { state: { _tag: 'Claimed', attempt: held } }],
        })

        expect(yield* complete).toEqual(receipt)
      }),
    ),
)

test('a stopped owner wakes who waits for its task or for Help, unless it is back at work', () =>
  withSignals(({ sql, objective, store, target, review, plan, register, create, claim, admit }) =>
    Effect.gen(function* () {
      const task = yield* create()

      yield* claim(3, task, review)

      const ready = yield* register(7, { until: 'Ready', task }, plan)

      expect(yield* pendingBoardSignals(sql)).toEqual([])

      yield* store.append(target, ended(review('claim').runId))

      yield* offerBoardSignals(sql, objective)

      expect(yield* pendingBoardSignals(sql)).toEqual([ready])

      yield* store.appendBatch(target, startedInput(InputId.make('back'), RunId.make('back')))

      expect(yield* admit(ready.operation)).toBeUndefined()

      yield* store.append(target, ended(RunId.make('back')))

      yield* offerBoardSignals(sql, objective)

      expect(yield* admit(ready.operation)).toEqual(heard('Ready', task, 'Stop', 4))

      const own = yield* register(8, { until: 'Help' })

      expect(yield* admit(own.operation)).toBeUndefined()

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('again'), RunId.make('again')),
        ended(RunId.make('again')),
      ])

      const help = yield* register(9, { until: 'Help' }, plan)

      expect(yield* admit(help.operation)).toEqual(heard('Help', task, 'Stop', 4))
    }),
  ))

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
      const wait = yield* register(7, { until: 'Ready' })

      yield* answer()

      const rejected = recover().pipe(
        Effect.provideService(Statement.CurrentTransformer, rejectReceipt),
      )

      expect(yield* Effect.flip(rejected)).toMatchObject({ reason: 'Unavailable' })
      expect(yield* read).toMatchObject({ revision: 6, ready: [] })
      expect(yield* pendingBoardSignals(sql)).toEqual([])

      yield* recover()

      expect(yield* admit(wait.operation)).toEqual(heard('Ready', task, 'Ready', 7))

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
          expect(yield* admitBoardSignal(sql, wait.operation)).toEqual(
            heard('Ready', task, 'Ready', 3),
          )

          return yield* Effect.fail('rollback')
        }),
      )

      expect(yield* Effect.flip(failedAdmission)).toBe('rollback')
      expect(yield* sql`SELECT 1 FROM room_wakes`).toEqual([])
      expect(yield* pendingBoardSignals(sql)).toEqual([wait])
      expect(yield* admit(wait.operation)).toEqual(heard('Ready', task, 'Ready', 3))
    }),
  ))

test('a group change wakes the member that waits for the task of a deleted owner', () =>
  withSignals(({ sql, store, target, review, plan, register, create, claim }) =>
    Effect.gen(function* () {
      const task = yield* create()

      yield* claim(3, task, review)

      const wait = yield* register(7, { until: 'Help', task }, plan)
      const changes = makeBoardChanges()
      const resumed = yield* Deferred.make<ThreadId>()

      yield* changes.take

      yield* sql`DELETE FROM threads WHERE id=${target}`

      changes.recheck('Retired')

      yield* startBoardWakes(
        sql,
        sql,
        {
          ...readOnlyExecution,
          resumeAgent: (id) => Effect.asVoid(Deferred.succeed(resumed, id)),
        },
        changes,
        true,
        store,
        undefined,
      )

      expect(yield* Deferred.await(resumed)).toBe(wait.threadId)
    }),
  ))
