import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { queuedInputs } from '@harness/agent-loop/thread-projections'
import { InputId, RunId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { makeThreadAuthority, readStoredThread } from '@harness/thread-runtime/thread-runtime'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Context, Deferred, Effect, Layer } from 'effect'
import { Statement } from 'effect/sql'

import { readOnlyDelivery } from './agent-delivery.ts'
import { dispatched, reviewer } from './board-dispatch.fixture.ts'
import { makeRequestDelivery, trackRequest } from './request-delivery.ts'
import { observeRequest } from './request-progress.ts'
import { makeRequestWaitCancellation } from './request-wait-cancellation.ts'
import { timed } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { cancelAgentWork, makeThreadCancellation } from './thread-cancellation.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { ThreadExecution, threadExecutionLayer } from './thread-execution.ts'
import { ended, fromPeer, startedTests } from './thread-requests.events.fixture.ts'
import { scripted } from './thread-requests.fixture.ts'
import { makeThreadRequests } from './thread-requests.ts'

const held = Effect.gen(function* () {
  const fixture = yield* dispatched
  const { store, target, source, identity, receipt, accepted, sql } = fixture

  const follow = (id: number) =>
    ({
      ...receipt,
      inputId: InputId.make('invitation:report' + id),
      text: '',
      continuation: true,
      mayNotify: true,
      background: [{ id, status: 'completed' }],
    }) as const

  yield* store.append(source, ended(identity.runId))

  yield* store.appendBatch(target, [
    receipt,
    accepted,
    startedTests(reviewer, 11),
    startedTests(reviewer, 12),
  ])

  yield* savedWatches(sql).save({
    threadId: target,
    runId: reviewer,
    id: 13,
    name: 'Watch',
    watch: {
      startedAt: 0,
      deadline: 60_000,
      target: { kind: 'check', command: 'true', interval: 10 },
    },
  })

  yield* store.appendBatch(target, [
    {
      _tag: 'RunEnded',
      runId: reviewer,
      waits: [
        { id: 11, runId: reviewer },
        { id: 12, runId: reviewer },
        { id: 13, runId: reviewer },
      ],
    },
    follow(11),
  ])

  return { ...fixture, follow }
})

const delivery = Effect.gen(function* () {
  const fixture = yield* held
  const { database, store, policy, source, project, intent, sql } = fixture
  const authority = yield* makeThreadAuthority
  const changes = makeThreadChanges()
  const stopped: Array<number> = []
  const discarded: Array<number> = []

  const cancellation = makeThreadCancellation({
    database,
    read: (id) => readStoredThread(database, id),
    authority,
    owner: () => undefined,
    isRunning: () => false,
    pausedInbox: () => undefined,
    ownershipChanged: () => undefined,
  })

  const waits = makeRequestWaitCancellation(database, {
    authority,
    changes,
    wake: () => undefined,
    background: {
      stop: (_, id) => {
        stopped.push(id)

        return undefined
      },
      acknowledge: () => undefined,
    },
    watches: {
      discard: (_, id) =>
        Effect.sync(() => {
          discarded.push(id)
        }),
    },
  })

  const cancelAgent = cancelAgentWork(cancellation.cancelAgent, waits, {
    taskFinished: () => undefined,
    wake: Effect.void,
  })

  const services = {
    ...readOnlyDelivery,
    changes,
    cancelAgent,
    place: () => Effect.die('Unexpected placement'),
    fetchBase: () => Effect.succeedNone,
    invitationReader: sql,
  }

  const busy = makeRequestDelivery(store, policy, {
    ...services,
    cancelAgent: () => Effect.fail(new WorkspaceError({ reason: 'Busy' })),
  })

  const { cancel, reconcile } = makeRequestDelivery(store, policy, services)
  const entry = trackRequest(source, project, intent, true)

  return {
    ...fixture,
    stopped,
    discarded,
    cancel: cancel(entry),
    retry: reconcile(entry),
    blocked: busy.reconcile(entry),
  }
})

test('cancelling the original invitation retires its reports, commands and watches across restart', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* delivery
      const { store, target, source, sql, cancel, stopped, discarded, intent, follow } = fixture
      const { request } = intent

      expect(yield* cancel).toBe('cancelled')

      expect(yield* store.backgroundWaits(target)).toEqual([])

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'cancelled', targetRun: reviewer },
      ])

      expect(tagged(yield* store.read(target), 'InputWithdrawn')).toMatchObject([
        { inputId: follow(11).inputId },
      ])

      expect(stopped).toEqual([12])
      expect(discarded).toEqual([13])

      expect((yield* observeRequest(store, target, request)).state).toMatchObject({
        _tag: 'ThreadRequestClosed',
        status: 'cancelled',
      })

      expect(
        yield* savedWatches(sql).settle(target, 13, {
          result: 'met',
          output: '',
          finishedAt: 1,
        }),
      ).toBe(false)

      expect(yield* cancel).toBe('unchanged')

      const { provider } = yield* planningServer(fixture, [])

      const sender = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'ThreadRequestClosed').length > 0,
      )

      expect(tagged(sender, 'ThreadRequestClosed')).toMatchObject([
        { request, status: 'cancelled' },
      ])

      expect(tagged(yield* store.read(target), 'InputAccepted')).toHaveLength(1)
      expect(provider.requests).toEqual([])
    }),
  ))

const rejectClaim: Statement.Transformer = (statement, sql) =>
  Effect.succeed(
    statement.compile()[0].includes('DELETE FROM background_waits')
      ? sql`SELECT * FROM unavailable_wait_claim`
      : statement,
  )

const settledWatches = Effect.gen(function* () {
  const fixture = yield* dispatched
  const { store, target, source, identity, receipt, accepted, sql } = fixture
  const user = RunId.make('private')
  const mine = InputId.make('mine')
  const watches = savedWatches(sql)

  const save = (id: number, runId: RunId) =>
    watches.save({
      threadId: target,
      id,
      runId,
      name: 'Watch ' + id,
      watch: {
        startedAt: 0,
        deadline: 60_000,
        target: { kind: 'check', command: 'true', interval: 10 },
        outcome: { result: 'met', output: '', finishedAt: id },
      },
    })

  yield* store.append(source, ended(identity.runId))

  yield* store.appendBatch(target, startedInput(mine, user))

  yield* save(14, user)

  const privateWait = { id: 14, runId: user }

  yield* store.appendBatch(target, [
    { _tag: 'RunEnded', runId: user, waits: [privateWait] },
    receipt,
    accepted,
  ])

  yield* save(11, reviewer)

  yield* store.append(target, {
    _tag: 'RunEnded',
    runId: reviewer,
    waits: [privateWait, { id: 11, runId: reviewer }],
  })

  return { ...fixture, mine }
})

test.each([
  { attempt: 'first attempt', failure: undefined },
  { attempt: 'retry', failure: 'Unavailable' },
])(
  'withdrawing a queued invitation on the $attempt delivers the settled private watch once',
  ({ attempt, failure }) =>
    timed(
      Effect.gen(function* () {
        const { database, directory, store, target, source, receipt, mine } = yield* settledWatches
        const provider = scripted(reply('Done.'))
        const startup = yield* Deferred.make<void>()
        const finished = yield* Deferred.make<void>()
        const base = yield* makeThreadAuthority

        const authority: ThreadAuthority = {
          ...base,
          withOwnership: (id, use) =>
            base
              .withOwnership(id, use)
              .pipe(
                Effect.tap(() =>
                  Deferred.succeed(provider.requests.length ? finished : startup, undefined),
                ),
              ),
        }

        const { service } = yield* makeThreadRequests(database, authority, undefined, true)

        const layer = threadExecutionLayer(
          database,
          authority,
          () => provider.layer,
          undefined,
          directory,
          undefined,
          undefined,
          undefined,
          undefined,
          service,
        )

        const execution = Context.get(yield* Layer.build(layer), ThreadExecution)
        const cancel = execution.cancelAgent(target, receipt.inputId, { source })

        yield* Deferred.await(startup)

        expect(queuedInputs(yield* store.read(target))).toMatchObject([
          { origin: receipt.origin, background: [{ id: 11 }] },
        ])

        const failed =
          attempt === 'retry'
            ? yield* Effect.flip(
                cancel.pipe(Effect.provideService(Statement.CurrentTransformer, rejectClaim)),
              )
            : undefined

        expect(failed?.reason).toBe(failure)
        expect(tagged(yield* store.read(target), 'InputWithdrawn')).toEqual([])

        expect(yield* cancel).toBe('cancelled')

        yield* Deferred.await(finished)

        const events = yield* store.read(target)
        const reports = tagged(events, 'InputQueued').filter(({ background }) => background)
        const result = yield* Effect.fromNullishOr(reports[1])

        expect(reports).toMatchObject([{ background: [{ id: 11 }] }, { background: [{ id: 14 }] }])
        expect(result).not.toHaveProperty('origin')

        expect(tagged(events, 'InputAccepted').map(({ inputId }) => inputId)).toEqual([
          mine,
          receipt.inputId,
          result.inputId,
        ])

        expect(yield* store.backgroundWaits(target)).toEqual([])
        expect(provider.requests).toHaveLength(1)
      }),
    ),
)

test('cancellation spans invitation runs without claiming a different request from the same sender', () =>
  run(
    Effect.gen(function* () {
      const { store, target, source, follow, cancel, stopped, discarded } = yield* delivery
      const continued = RunId.make('continued')
      const other = RunId.make('other')

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', runId: continued, inputId: follow(11).inputId },
        startedTests(continued, 14),
        {
          _tag: 'RunEnded',
          runId: continued,
          waits: [
            { id: 12, runId: reviewer },
            { id: 13, runId: reviewer },
            { id: 14, runId: continued },
          ],
        },
        follow(14),
        ...fromPeer(InputId.make('ordinary'), other, source),
        startedTests(other, 15),
        { _tag: 'RunEnded', runId: other, waits: [{ id: 15, runId: other }] },
      ])

      expect(yield* cancel).toBe('cancelled')
      expect(yield* store.backgroundWaits(target)).toMatchObject([{ id: 15, runId: other }])
      expect(stopped).toEqual([12])
      expect(discarded).toEqual([13])
    }),
  ))

test('a matching wait number does not let a sender stop an unbound private continuation', () =>
  run(
    Effect.gen(function* () {
      const { store, target, cancel, stopped, discarded, follow } = yield* delivery
      const { origin: _origin, ...unbound } = follow(12)
      const inputId = InputId.make('private')

      yield* store.appendBatch(target, [
        { ...unbound, inputId },
        { _tag: 'InputAccepted', runId: RunId.make('private'), inputId },
      ])

      expect(yield* cancel).toBe('unchanged')
      expect(tagged(yield* store.read(target), 'RunCancelled')).toEqual([])
      expect(stopped).toEqual([])
      expect(discarded).toEqual([])
    }),
  ))

test('a sender stop of an accepted continuation retries the remaining waits without stopping later work', () =>
  run(
    Effect.gen(function* () {
      const { store, source, target, follow, cancel, retry, stopped, discarded } = yield* delivery
      const runId = RunId.make('resumed')
      const later = RunId.make('later')

      yield* store.appendBatch(target, [
        follow(12),
        { _tag: 'InputAccepted', runId, inputId: follow(11).inputId },
      ])

      const interrupted = yield* Effect.result(
        cancel.pipe(Effect.provideService(Statement.CurrentTransformer, rejectClaim)),
      )

      expect(tagged(yield* store.read(target), 'RunCancelled')).toMatchObject([{ runId, source }])
      expect(interrupted).toMatchObject({ _tag: 'Failure', failure: { reason: 'Unavailable' } })
      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toEqual([])

      yield* store.appendBatch(target, [
        ...startedInput(InputId.make('mine'), later),
        startedTests(later, 14),
      ])

      yield* retry

      const events = yield* store.read(target)

      expect(tagged(events, 'RunCancelled')).toMatchObject([{ runId, source }])
      expect(queuedInputs(events)).toEqual([])
      expect(yield* store.backgroundWaits(target)).toMatchObject([{ id: 14, runId: later }])
      expect(stopped).toEqual([])
      expect(discarded).toEqual([13])

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { targetRun: runId, status: 'cancelled' },
      ])
    }),
  ))

test('retrying a sender stop leaves a newer private command with the same number alone', () =>
  run(
    Effect.gen(function* () {
      const { store, source, target, follow, retry, stopped } = yield* delivery
      const runId = RunId.make('continued')
      const later = RunId.make('later')
      const privateCommand = startedTests(later, 12)

      if (privateCommand._tag !== 'CommandSessionOpened' || !privateCommand.background) {
        return yield* Effect.die('Expected a background command')
      }

      yield* store.appendBatch(target, [
        { _tag: 'InputAccepted', runId, inputId: follow(11).inputId },
        { _tag: 'RunCancelled', runId, source },
        ...startedInput(InputId.make('new'), later),
        { ...privateCommand, background: { ...privateCommand.background, completion: 'notify' } },
      ])

      yield* retry

      expect(yield* store.backgroundWaits(target)).toEqual([])
      expect(stopped).toEqual([])
    }),
  ))

test('takeover withdraws only the invitation reports before recording the sender outcome', () =>
  run(
    Effect.gen(function* () {
      const { store, source, target, follow, blocked, retry } = yield* delivery
      const privateRun = RunId.make('private')
      const next = InputId.make('later')

      yield* store.appendBatch(target, [
        follow(12),
        ...startedInput(InputId.make('mine'), privateRun),
        startedTests(privateRun, 14),
        ended(privateRun),
        startedInput(next, privateRun)[0],
      ])

      const result = yield* Effect.result(blocked)

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toEqual([])
      expect(result).toMatchObject({ _tag: 'Failure', failure: { reason: 'Busy' } })

      yield* retry

      const events = yield* store.read(target)

      expect(queuedInputs(events).map(({ inputId }) => inputId)).toEqual([next])

      expect(tagged(events, 'InputWithdrawn').map(({ inputId }) => inputId)).toEqual([
        follow(11).inputId,
        follow(12).inputId,
      ])

      expect((yield* store.backgroundWaits(target)).map(({ id }) => id)).toEqual([13, 14])

      expect(tagged(yield* store.read(source), 'ThreadRequestClosed')).toMatchObject([
        { status: 'taken_over' },
      ])
    }),
  ))
