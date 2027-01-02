import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { residentDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, ResponseId } from '@harness/contracts/ids'
import { Context, Deferred, Duration, Effect, Fiber, Layer, Option, Scope, Stream } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import {
  assistantText,
  responseEnded,
  stop,
} from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reviewer } from './board-dispatch.fixture.ts'
import {
  charged,
  fullWake,
  inputId,
  restartWake,
  recovery,
  savedProgress,
} from './board-wake-dispatch.fixture.ts'
import { pollUntil, run, tagged } from './scenario.test-utils.ts'
import { names } from './thread-requests.fixture.ts'

const barrier = Effect.gen(function* () {
  const hold = yield* Deferred.make<void>()
  const proceed = yield* Deferred.make<void>()

  return {
    pause: Deferred.succeed(hold, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
    reached: Deferred.await(hold),
    release: Deferred.succeed(proceed, undefined),
  }
})

const dm = { inputId: InputId.make('dm'), text: 'New direction' }

const joinedOnce = Effect.fnUntraced(function* ({
  released,
  provider,
  debit,
}: Pick<Effect.Success<ReturnType<typeof recovery>>, 'released' | 'provider' | 'debit'>) {
  const events = yield* released
  const last = provider.requests.at(-1)

  expect(tagged(events, 'RunCancelled')).toEqual([])

  expect(tagged(events, 'InputAccepted')).toMatchObject([
    { runId: reviewer },
    { inputId: dm.inputId, runId: reviewer },
  ])

  expect(last?.runId).toBe(reviewer)

  expect(
    last?.messages.filter((entry) => entry._tag === 'UserMessage' && entry.text === dm.text),
  ).toHaveLength(1)

  expect(tagged(events, 'RunEnded')).toMatchObject([{ runId: reviewer }])
  expect(yield* debit).toEqual([[1]])
})

const beforeEntry =
  (sql: SqlClient.SqlClient, pause: Effect.Effect<void>): Statement.Transformer =>
  (statement) =>
    Effect.gen(function* () {
      const [query] = statement.compile()

      if (
        query.includes('FROM board_signals s CROSS JOIN') &&
        Option.isSome(yield* Effect.serviceOption(sql.transactionService))
      ) {
        yield* sql.afterCommit(pause)
      }

      return statement
    })

const entryRace = Effect.fnUntraced(function* (
  room: Effect.Success<typeof charged>,
  full: boolean,
  debits: number,
) {
  const { database, source, target, identity } = room
  const sql = Context.get(yield* Layer.build(threadDatabaseWriter(database)), SqlClient.SqlClient)
  const store = Context.get(yield* Layer.build(ThreadStore.sqlite(database)), ThreadStore)

  const { execution, provider, turns, resume, withdraw, debit } = yield* recovery(Effect.void, {
    ...room,
    sql,
    store,
  })

  const { pause, reached, release } = yield* barrier
  const id = full ? source : target

  const dispatch = full
    ? execution.submit({ id, inputId, text: '', continuation: true }).pipe(Effect.asVoid)
    : resume

  yield* dispatch.pipe(Effect.provideService(Statement.CurrentTransformer, beforeEntry(sql, pause)))

  yield* reached

  const stopping = yield* Effect.forkScoped(
    full ? execution.cancel(source, identity.runId) : withdraw,
  )

  yield* pollUntil(store.read(source), (events) =>
    ['RunCancelled', 'ThreadRequestClosed'].includes(events.at(-1)?._tag ?? ''),
  )

  expect(provider.requests).toEqual([])
  expect(turns).toEqual([])

  yield* release

  yield* Fiber.join(stopping)

  const history = yield* pollUntil(store.read(id), () => !execution.agentBusy(id))

  expect(tagged(history, 'RunEnded')).toEqual([])
  expect(provider.requests).toEqual([])
  expect(turns).toEqual([])
  expect(yield* debit).toEqual([[debits]])
})

test.each([
  { worker: false, full: false, debits: 1 },
  { worker: true, full: false, debits: 1 },
  { worker: false, full: true, debits: 2 },
  { worker: true, full: true, debits: 2 },
])(
  'a stop or a withdrawal after writer commit precedes lazy provider entry (worker=$worker, Full=$full)',
  ({ worker, full, debits }) =>
    run(
      Effect.gen(function* () {
        const room = yield* charged

        if (full) {
          yield* fullWake(room)
        }

        const race = entryRace(room, full, debits)

        yield* worker
          ? race.pipe(Effect.provide(residentDatabaseWorkers(room.database)), Effect.scoped)
          : race
      }),
    ),
)

test('a stop committed at writer release cannot precede the first Stream.unwrap instruction', () =>
  run(
    Effect.gen(function* () {
      const entries: Array<string> = []

      const room = yield* recovery(Effect.void, undefined, () =>
        Stream.unwrap(
          Effect.sync(() => {
            entries.push('entered')

            return stop()
          }),
        ),
      )

      const { sql, source, identity, execution, store, resume, released, provider, debit } = room
      const { pause, reached, release } = yield* barrier

      const whenReleased = Effect.flatMap(Effect.serviceOption(Scope.Scope), (scope) =>
        Scope.addFinalizer(Option.getOrThrow(scope), pause),
      )

      yield* Effect.addFinalizer(() => release)

      yield* resume.pipe(
        Effect.provideService(Statement.CurrentTransformer, beforeEntry(sql, whenReleased)),
      )

      yield* reached

      const atRelease = [...entries]

      yield* execution.cancel(source, identity.runId)

      const last = (yield* store.read(source)).at(-1)

      yield* release

      yield* released

      expect(last?._tag).toBe('RunCancelled')
      expect(atRelease).toEqual(['entered'])
      expect(entries).toEqual(['entered'])
      expect(provider.requests).toHaveLength(1)
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('the writer is free during provider I/O and each item in the first and later chunks is delivered once', () =>
  run(
    Effect.gen(function* () {
      const room = yield* charged
      const { sql } = room
      const opened: Array<boolean> = []

      const { resume, released, provider } = yield* recovery(Effect.void, room, () =>
        Stream.unwrap(
          Effect.gen(function* () {
            opened.push(Option.isSome(yield* Effect.serviceOption(sql.transactionService)))

            yield* sql.withTransaction(sql`SELECT 1`).pipe(Effect.orDie)

            return Stream.fromArrays(
              [assistantText('one'), assistantText('two')],
              [assistantText('three'), responseEnded()],
            )
          }),
        ),
      )

      yield* resume

      const events = yield* released

      const texts = tagged(events, 'ItemCompleted').flatMap(({ item }) =>
        item._tag === 'AssistantText' ? [item.text] : [],
      )

      expect(opened).toEqual([false])
      expect(provider.requests).toHaveLength(1)
      expect(texts).toEqual(['one', 'two', 'three'])
      expect(tagged(events, 'RunEnded')).toMatchObject([{ runId: reviewer }])
    }),
  ))

test('cancelling a blocked first pull interrupts the provider without waiting for a chunk', () =>
  run(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>()
      const interrupted = yield* Deferred.make<void>()

      const { execution, target, resume, released, provider, debit } = yield* recovery(
        Effect.void,
        undefined,
        () =>
          Stream.unwrap(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
            ),
          ),
      )

      yield* resume

      yield* Deferred.await(entered)

      yield* execution.cancel(target, reviewer)

      const events = yield* released

      expect(Deferred.isDoneUnsafe(interrupted)).toBe(true)
      expect(tagged(events, 'RunCancelled')).toMatchObject([{ runId: reviewer }])
      expect(tagged(events, 'RunEnded')).toEqual([])
      expect(provider.requests).toHaveLength(1)
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('a terminal first-pull failure reaches the run without a dispatch retry', () =>
  run(
    Effect.gen(function* () {
      const failure = new ProviderError({ reason: 'BillingRestricted', message: 'Restricted' })

      const { resume, released, provider, debit } = yield* recovery(Effect.void, undefined, () =>
        Stream.unwrap(Effect.fail(failure)),
      )

      yield* resume

      const events = yield* released

      expect(tagged(events, 'RunEnded')).toMatchObject([
        { runId: reviewer, failure: { reason: 'BillingRestricted' } },
      ])

      expect(tagged(events, 'ResponseRetryScheduled')).toEqual([])
      expect(provider.requests).toHaveLength(1)
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('a private DM during deferred provider entry joins the paid run before its first request', () =>
  run(
    Effect.gen(function* () {
      const room = yield* recovery()
      const { sql, target, execution, resume, provider } = room
      const { pause, reached, release } = yield* barrier

      yield* resume.pipe(
        Effect.provideService(Statement.CurrentTransformer, beforeEntry(sql, pause)),
      )

      yield* reached

      yield* execution.submit({ id: target, ...dm })

      yield* release

      yield* joinedOnce(room)

      expect(provider.requests).toHaveLength(1)
    }),
  ))

test.each([
  { full: false, note: true, stage: 'accepted', debits: 1, intervention: 'withdraw' },
  { full: true, note: true, stage: 'accepted', debits: 2, intervention: 'cancel' },
  { full: false, note: true, stage: 'retry', debits: 1, intervention: 'withdraw' },
  { full: true, note: true, stage: 'retry', debits: 2, intervention: 'cancel' },
  { full: false, note: true, stage: 'retry', debits: 1, intervention: 'disable' },
  { full: false, note: true, stage: 'partial', debits: 1, intervention: 'disable' },
  { full: true, note: false, stage: 'partial', debits: 2, intervention: 'cancel' },
  { full: false, note: false, stage: 'partial', debits: 1, intervention: 'withdraw' },
  { full: false, note: false, stage: 'interrupted retry', debits: 1, intervention: 'disable' },
  { full: false, note: true, stage: 'partial', debits: 1, intervention: 'response end' },
] as const)(
  'startup guards $stage on $intervention (Full=$full, Continue=$note)',
  ({ full, note, stage, debits, intervention }) =>
    run(
      Effect.gen(function* () {
        const { pause, reached, release } = yield* barrier
        const room = yield* restartWake(full, note, stage, pause)
        const { runId, provider, turns, debit, cancel, withdraw, released } = room

        yield* reached

        if (intervention === 'response end') {
          yield* room.store.append(room.id, {
            _tag: 'ResponseEnded',
            responseId: ResponseId.make('partial'),
            runId,
            decision: 'End',
            model: 'stub',
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            promptCharacters: 0,
          })
        } else if (intervention === 'disable') {
          yield* room.allow(false)

          yield* room.allow(true)
        } else {
          yield* intervention === 'withdraw' ? withdraw : cancel
        }

        yield* release

        const history = yield* released

        expect(turns).toEqual([])
        expect(provider.requests).toEqual([])
        expect(tagged(history, 'RunEnded')).toEqual([])
        expect(tagged(history, 'RunCancelled')).toMatchObject([{ runId }])
        expect(yield* debit).toEqual([[debits]])
      }),
    ),
)

test.each([
  { full: false, note: true, stage: 'accepted', debits: 1, inputs: 2 },
  { full: false, note: true, stage: 'partial', debits: 1, inputs: 2 },
  { full: true, note: false, stage: 'partial', debits: 2, inputs: 1 },
  { full: false, note: false, stage: 'retry', debits: 1, inputs: 1 },
  { full: false, note: false, stage: 'interrupted retry', debits: 1, inputs: 1 },
] as const)(
  'startup dispatches a valid $stage once on the same paid run (Full=$full, Continue=$note)',
  ({ full, note, stage, debits, inputs }) =>
    run(
      Effect.gen(function* () {
        const { released, turns, provider, debit, runId } = yield* restartWake(full, note, stage)
        const events = yield* released

        expect(turns).toEqual(['started'])
        expect(provider.requests.map((request) => request.runId)).toEqual([runId])
        expect(names(provider.requestAt(0))).toContain('board')
        expect(names(provider.requestAt(0)).includes('invite_peers')).toBe(full)
        expect(tagged(events, 'InputAccepted')).toHaveLength(inputs)
        expect(tagged(events, 'RunEnded')).toMatchObject([{ runId }])
        expect(yield* debit).toEqual([[debits]])
      }),
    ),
)

test('a private DM joins the paid run of a recovered partial', () =>
  run(
    Effect.gen(function* () {
      const room = yield* recovery()
      const { execution, target, provider, store } = room

      yield* store.appendBatch(target, savedProgress(reviewer, 'partial'))

      yield* execution.submit({ id: target, ...dm })

      yield* joinedOnce(room)

      expect(provider.requests).toHaveLength(1)
    }),
  ))

test.each([
  { gone: false, requests: 2, entries: ['started'] },
  { gone: true, requests: 1, entries: [] },
])(
  'a transport retry rechecks the consumed signal (withdrawn=$gone)',
  ({ gone, requests, entries }) =>
    run(
      Effect.gen(function* () {
        const { pause, reached, release } = yield* barrier
        let attempts = 0
        const gate = Effect.suspend(() => (++attempts === 2 ? pause : Effect.void))

        const { store, target, provider, turns, debit, withdraw, resume, released } =
          yield* recovery(gate, undefined, () =>
            Stream.fail(
              new ProviderError({
                reason: 'TransportFailed',
                message: 'offline',
                retryAfter: Duration.zero,
              }),
            ),
          )

        yield* resume

        yield* reached

        expect(tagged(yield* store.read(target), 'ResponseRetryScheduled')).toHaveLength(1)
        expect(provider.requests).toHaveLength(1)

        if (gone) {
          yield* withdraw
        }

        yield* release

        yield* released

        expect(turns).toEqual([...entries])
        expect(provider.requests).toHaveLength(requests)
        expect(yield* debit).toEqual([[1]])
      }),
    ),
)
