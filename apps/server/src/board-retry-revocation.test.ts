import { expect, test } from 'bun:test'

import { ProviderError } from '@harness/agent-loop/model-provider'
import { InputId, ResponseId } from '@harness/contracts/ids'
import { Deferred, Duration, Effect, Stream } from 'effect'

import { assistantText } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { reviewer } from './board-dispatch.fixture.ts'
import { charged, inputId, parkReady, recovery, wake } from './board-wake-dispatch.fixture.ts'
import { pollUntil, run, tagged } from './scenario.test-utils.ts'

const partial = Effect.fnUntraced(function* (full: boolean) {
  const closed = yield* Deferred.make<void>()
  const proceed = yield* Deferred.make<void>()

  const offline = new ProviderError({
    reason: 'TransportFailed',
    message: 'offline',
    retryAfter: Duration.zero,
  })

  const failure = Deferred.succeed(closed, undefined).pipe(
    Effect.andThen(Deferred.await(proceed)),
    Effect.andThen(Effect.fail(offline)),
  )

  const room = yield* recovery(Effect.void, undefined, () =>
    Stream.concat(Stream.make(assistantText('Partial reply')), Stream.fromEffect(failure)),
  )

  const { execution, source, target, store, sql, provider } = room
  const id = full ? source : target
  const wait = room.plan('control')
  const runId = full ? wait.runId : reviewer

  if (full) {
    yield* room.allow(true)

    yield* room.asSource(parkReady(room, wait))

    expect(yield* room.asSource(room.board.resumeBoard(wait))).toBe(true)

    yield* execution.submit({ id, inputId, text: '', continuation: true })
  } else {
    yield* room.resume
  }

  yield* Deferred.await(closed)

  const release = Deferred.succeed(proceed, undefined)

  yield* Effect.addFinalizer(() => release)

  const state = sql`SELECT state,settled FROM board_waits WHERE thread_id=${id}`.values

  const finish = release.pipe(
    Effect.andThen(pollUntil(store.read(id), () => !execution.agentBusy(id))),
  )

  expect((yield* store.read(id)).at(-1)).toMatchObject({ _tag: 'ItemCompleted', runId })
  expect(provider.requests).toHaveLength(1)
  expect(yield* state).toEqual([['Consumed', 1]])

  return { ...room, finish, state, runId }
})

const roles = [
  { full: false, debits: 1 },
  { full: true, debits: 2 },
]

test.each(roles)(
  'disabling coordination between partial output and retry revokes the paid wake (Full=$full)',
  ({ full, debits }) =>
    run(
      Effect.gen(function* () {
        const { allow, provider, turns, debit, state, runId, finish } = yield* partial(full)

        yield* allow(false)

        const disabled = yield* state

        yield* allow(true)

        const events = yield* finish

        expect(provider.requests.map((request) => request.runId)).toEqual([runId])
        expect(turns).toEqual([])
        expect(disabled).toEqual([['Cancelled', 1]])
        expect(tagged(events, 'ResponseRetryScheduled')).toMatchObject([{ runId }])
        expect(events.at(-1)).toMatchObject({ _tag: 'RunCancelled', runId })
        expect(yield* debit).toEqual([[debits]])
      }),
    ),
)

test.each(roles)(
  'a permitted retry after partial output keeps its original charge (Full=$full)',
  ({ full, debits }) =>
    run(
      Effect.gen(function* () {
        const { provider, turns, debit, runId, finish } = yield* partial(full)
        const events = yield* finish

        expect(provider.requests.map((request) => request.runId)).toEqual([runId, runId])
        expect(turns).toEqual(['started'])
        expect(events.at(-1)).toMatchObject({ _tag: 'RunEnded', runId })
        expect(yield* debit).toEqual([[debits]])
      }),
    ),
)

test.each([false, true])(
  'a response end before disable protects the paid result (text=%s)',
  (text) =>
    run(
      Effect.gen(function* () {
        const { store, target, allow, sql } = yield* charged
        const responseId = ResponseId.make('done')

        if (text) {
          yield* store.append(target, {
            _tag: 'ItemCompleted',
            runId: reviewer,
            responseId,
            item: { _tag: 'AssistantText', text: 'Done' },
          })
        }

        yield* store.append(target, {
          _tag: 'ResponseEnded',
          runId: reviewer,
          responseId,
          decision: 'End',
          model: 'stub',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          promptCharacters: 0,
        })

        yield* allow(false)

        expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Consumed']])
        expect(yield* sql`SELECT cause FROM room_wakes`.values).toEqual([['Board']])
      }),
    ),
)

const dm = {
  _tag: 'InputQueued',
  inputId: InputId.make('dm'),
  text: 'New direction',
  delivery: 'Interrupt',
  attachments: [],
  mentions: [],
} as const

const answeredOnce = Effect.fnUntraced(function* (
  { released, provider, debit }: Effect.Success<ReturnType<typeof recovery>>,
  requests: number,
) {
  const events = yield* released

  expect(tagged(events, 'InputAccepted')).toMatchObject([
    { runId: reviewer },
    { runId: reviewer, inputId: dm.inputId },
  ])

  expect(tagged(events, 'RunCancelled')).toEqual([])
  expect(tagged(events, 'RunEnded')).toMatchObject([{ runId: reviewer }])
  expect(provider.requests).toHaveLength(requests)
  expect(provider.requests.at(-1)?.messages.at(-1)).toMatchObject({ text: dm.text })
  expect(yield* debit).toEqual([[1]])
})

test('a message that arrives as the first paid response fails is answered by its retry', () =>
  run(
    Effect.gen(function* () {
      const paid = yield* charged
      const { store, target } = paid

      const offline = new ProviderError({
        reason: 'TransportFailed',
        message: 'offline',
        retryAfter: Duration.zero,
      })

      const room = yield* recovery(Effect.void, paid, () =>
        Stream.unwrap(Effect.as(Effect.orDie(store.append(target, dm)), Stream.fail(offline))),
      )

      yield* room.resume

      yield* answeredOnce(room, 2)
    }),
  ))

test('a message that arrives with a notice while the paid request is prepared is answered', () =>
  run(
    Effect.gen(function* () {
      const preparing = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const room = yield* recovery(
        Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(proceed))),
      )

      const { store, target, execution } = room

      yield* execution.resumeAgent(target, wake)

      yield* Deferred.await(preparing)

      yield* store.append(target, dm)

      yield* Effect.forkScoped(execution.signalRead(target), { startImmediately: true })

      yield* Deferred.succeed(proceed, undefined)

      yield* answeredOnce(room, 1)
    }),
  ))
