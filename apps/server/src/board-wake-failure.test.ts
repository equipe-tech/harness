import { expect, test } from 'bun:test'

import { pendingInput } from '@harness/agent-loop/thread-projections'
import { InputId } from '@harness/contracts/ids'
import { Deferred, Effect, FileSystem } from 'effect'
import { Statement } from 'effect/sql'

import { reviewer } from './board-dispatch.fixture.ts'
import { charged, continuation, inputId, recovery } from './board-wake-dispatch.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { names } from './thread-requests.fixture.ts'

const failed = Effect.gen(function* () {
  const room = yield* recovery()
  const { target, execution, sql, submit, released } = room
  const inbox = yield* execution.changes.subscribe(target)

  yield* sql`CREATE TEMP TRIGGER refuse_acceptance BEFORE INSERT ON main.thread_events
    WHEN json_extract(NEW.payload,'$._tag')='InputAccepted'
      AND json_extract(NEW.payload,'$.inputId')='continue'
    BEGIN SELECT RAISE(ABORT, 'Rejected continuation'); END`

  yield* submit

  yield* inbox.take.pipe(Effect.repeat({ until: (changes) => changes.has('Released') }))

  yield* sql`DROP TRIGGER refuse_acceptance`

  yield* execution.releasePausedRun(target)

  const paused = yield* released

  expect(paused.slice(-2)).toMatchObject([
    { _tag: 'InputWithdrawn', inputId },
    { _tag: 'RunPaused', runId: reviewer, reason: 'ThreadStoreFailed', failedBoardNote: inputId },
  ])

  expect(pendingInput(paused)).toEqual([])

  return { ...room, paused }
})

const checkoutFailure = Effect.fnUntraced(function* (direct: boolean) {
  const room = yield* recovery()
  const { store, target, project, resume, released, submit } = room
  const fs = yield* FileSystem.FileSystem

  yield* store.append(target, continuation)

  yield* fs.rename(project, project + '-moved')

  const attempt = direct ? Effect.asVoid(submit) : resume

  expect(yield* Effect.flip(attempt)).toMatchObject({ reason: 'WorkingDirectoryMissing' })

  const paused = yield* released

  yield* fs.rename(project + '-moved', project)

  expect(paused.slice(-2)).toMatchObject([
    { _tag: 'InputWithdrawn', inputId },
    { _tag: 'RunPaused', runId: reviewer, reason: 'InvalidRequest', failedBoardNote: inputId },
  ])

  expect(pendingInput(paused)).toEqual([])

  return { ...room, paused }
})

const pauseCases = {
  acceptance: failed,
  checkout: checkoutFailure(false),
  submission: checkoutFailure(true),
}

test.each(['acceptance', 'checkout', 'submission'] as const)(
  'a failed %s is acknowledged once and cannot replay after the issuer stops',
  (stage) =>
    run(
      Effect.gen(function* () {
        const {
          target,
          execution,
          provider,
          turns,
          debit,
          resume,
          released,
          submit,
          store,
          source,
          identity,
          paused,
        } = yield* pauseCases[stage]

        yield* resume

        expect(yield* released).toEqual(paused)

        yield* execution.cancel(source, identity.runId)

        expect((yield* store.read(source)).at(-1)?._tag).toBe('RunCancelled')

        expect(yield* submit).toBe(inputId)

        const request = { id: target, inputId, text: '', continuation: true } as const

        expect(yield* execution.acceptedInput(request)).toBe(false)

        expect(yield* Effect.flip(execution.submit({ ...request, text: 'other' }))).toMatchObject({
          reason: 'InvalidInput',
        })

        expect(
          yield* Effect.flip(execution.submit({ ...request, inputId: InputId.make('fresh') })),
        ).toMatchObject({ reason: 'InvalidInput' })

        expect(yield* released).toEqual(paused)
        expect(provider.requests).toEqual([])
        expect(turns).toEqual([])
        expect(yield* debit).toEqual([[1]])
      }),
    ),
)

test('a checkout failure on an unsaved Continue does not retire another note or grant a receipt', () =>
  run(
    Effect.gen(function* () {
      const { execution, target, project, store, released, provider, debit } = yield* recovery()
      const fs = yield* FileSystem.FileSystem

      const request = {
        id: target,
        inputId: InputId.make('unsaved'),
        text: '',
        continuation: true,
      } as const

      yield* fs.rename(project, project + '-moved')

      expect(yield* Effect.flip(execution.submit(request))).toMatchObject({
        reason: 'WorkingDirectoryMissing',
      })

      const untouched = yield* released

      expect(tagged(untouched, 'RunPaused')).toEqual([])
      expect(pendingInput(untouched)).toEqual([])

      yield* store.append(target, continuation)

      expect(yield* Effect.flip(execution.submit(request))).toMatchObject({
        reason: 'WorkingDirectoryMissing',
      })

      expect(yield* execution.acceptedInput(request)).toBe(false)
      expect(pendingInput(yield* released)).toMatchObject([continuation])

      yield* fs.rename(project + '-moved', project)

      expect(yield* Effect.flip(execution.submit(request))).toMatchObject({
        reason: 'InvalidInput',
      })

      expect(provider.requests).toEqual([])
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('an unrelated withdrawn Continue is not acknowledged as a failed Board acceptance', () =>
  run(
    Effect.gen(function* () {
      const { store, target, provider, submit } = yield* recovery()

      yield* store.appendBatch(target, [continuation, { _tag: 'InputWithdrawn', inputId }])

      expect(yield* Effect.flip(submit)).toMatchObject({ reason: 'InvalidInput' })
      expect(provider.requests).toEqual([])
    }),
  ))

test.each([
  { reason: 'InvalidRequest', message: 'unmarked checkout pause' },
  { reason: 'ProviderUnavailable', message: 'unmarked model pause' },
  { reason: 'ThreadStoreFailed', message: 'unmarked storage pause' },
  { reason: 'InvalidRequest', message: 'another note', failedBoardNote: InputId.make('other') },
  { reason: 'SignedOut', message: 'unrelated reason', failedBoardNote: inputId },
] as const)('a withdrawal followed by $message has no failed-note receipt', (pause) =>
  run(
    Effect.gen(function* () {
      const { store, target, provider, submit } = yield* recovery()

      yield* store.appendBatch(target, [
        continuation,
        { _tag: 'InputWithdrawn', inputId },
        { _tag: 'RunPaused', runId: reviewer, ...pause },
      ])

      expect(yield* Effect.flip(submit)).toMatchObject({ reason: 'InvalidInput' })
      expect(provider.requests).toEqual([])
    }),
  ),
)

test('startup retires a queued Continue when the paid run has an unavailable model', () =>
  run(
    Effect.gen(function* () {
      const { target, database, directory, store, sql } = yield* charged

      yield* store.append(target, continuation)

      yield* sql`UPDATE threads SET model='missing' WHERE id=${target}`

      const { execution, provider } = yield* planningServer({ id: target, database, directory }, [])

      const events = yield* pollUntil(
        store.read(target),
        (history) => history.at(-1)?._tag === 'RunPaused' && !execution.agentBusy(target),
      )

      expect(events.slice(-2)).toMatchObject([
        { _tag: 'InputWithdrawn', inputId },
        {
          _tag: 'RunPaused',
          runId: reviewer,
          reason: 'ProviderUnavailable',
          failedBoardNote: inputId,
        },
      ])

      expect(pendingInput(events)).toEqual([])

      const request = { id: target, inputId, text: '', continuation: true } as const

      expect(yield* execution.submit(request)).toBe(inputId)
      expect(yield* execution.acceptedInput(request)).toBe(false)
      expect(yield* store.read(target)).toEqual(events)
      expect(provider.requests).toEqual([])
      expect(yield* sql`SELECT count(*) FROM room_wakes WHERE id<0`.values).toEqual([[1]])
    }),
  ))

test('re-enabling collaboration cannot revive an accepted wake before its first output', () =>
  run(
    Effect.gen(function* () {
      const { allow, execution, store, target, released, turns, provider, debit } =
        yield* recovery()

      yield* store.appendBatch(target, [
        continuation,
        { _tag: 'InputAccepted', runId: reviewer, inputId },
      ])

      yield* allow(false)

      yield* allow(true)

      yield* execution.continueRun(target)

      const events = yield* released

      expect(provider.requests).toEqual([])
      expect(turns).toEqual([])
      expect(tagged(events, 'RunCancelled')).toMatchObject([{ runId: reviewer }])
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test.each(['acceptance', 'checkout', 'submission'] as const)(
  'a fresh Continue after a failed %s requires the same live invitation and debit',
  (stage) =>
    run(
      Effect.gen(function* () {
        const { execution, target, provider, debit, released } = yield* pauseCases[stage]

        yield* execution.submit({
          id: target,
          inputId: InputId.make('fresh'),
          text: '',
          continuation: true,
        })

        const history = yield* released

        expect(tagged(history, 'InputAccepted')).toMatchObject([
          { runId: reviewer },
          { runId: reviewer, inputId: 'fresh' },
        ])

        expect(provider.requests).toHaveLength(1)
        expect(names(provider.requestAt(0))).toContain('board')
        expect(names(provider.requestAt(0))).not.toContain('invite_peer')
        expect(yield* debit).toEqual([[1]])
      }),
    ),
)

test('a private message after a failed acceptance joins the paused run even if the issuer stopped', () =>
  run(
    Effect.gen(function* () {
      const { execution, target, provider, debit, cancel, released } = yield* failed
      const inputId = InputId.make('private')

      yield* cancel

      yield* execution.submit({ id: target, inputId, text: 'New direction' })

      const history = yield* released

      expect(tagged(history, 'RunCancelled')).toEqual([])

      expect(tagged(history, 'InputAccepted')).toMatchObject([
        { runId: reviewer },
        { runId: reviewer, inputId },
      ])

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).runId).toBe(reviewer)
      expect(provider.requestAt(0).messages.at(-1)).toMatchObject({ text: 'New direction' })
      expect(yield* debit).toEqual([[1]])
    }),
  ))

const fault =
  (stage: string, fail: () => boolean): Statement.Transformer =>
  (statement, make) => {
    const [query] = statement.compile()

    return Effect.succeed(
      query.includes('FROM board_signals s CROSS JOIN') && query.includes(stage) && fail()
        ? make`SELECT 1 FROM unavailable_wake_storage`
        : statement,
    )
  }

test.each(['w.settled=0', 'w.settled=1'])(
  'exhausted reads recover the exact authorized turn (%s)',
  (stage) =>
    run(
      Effect.gen(function* () {
        const { source, target, identity, database, directory, store, sql } = yield* charged

        yield* store.append(source, ended(identity.runId))

        yield* store.append(target, continuation)

        let failures = 0

        const probe = fault(stage, () => {
          if (failures === 4) {
            return false
          }

          failures += 1

          return true
        })

        const server = yield* planningServer({ database, directory, id: target }, [
          reply('Done'),
        ]).pipe(Effect.provideService(Statement.CurrentTransformer, probe))

        const sent = yield* pollUntil(
          store.read(source),
          (events) =>
            tagged(events, 'ThreadRequestClosed').length > 0 && !server.execution.agentBusy(target),
        )

        const events = yield* store.read(target)

        expect(failures).toBe(4)
        expect(tagged(sent, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])

        expect(tagged(events, 'InputAccepted')).toMatchObject([
          { runId: reviewer },
          { runId: reviewer, inputId },
        ])

        expect(tagged(events, 'InputWithdrawn')).toEqual([])
        expect(server.provider.requests).toHaveLength(1)
        expect(names(server.provider.requestAt(0))).toContain('board')
        expect(names(server.provider.requestAt(0))).not.toContain('invite_peer')
        expect(yield* sql`SELECT count(*) FROM room_wakes WHERE id<0`.values).toEqual([[1]])
      }),
    ),
)

test('a private message during a dispatch storage outage joins the paid run without its signal check', () =>
  run(
    Effect.gen(function* () {
      const { execution, submit, target, released, provider, debit } = yield* recovery()
      const checking = yield* Deferred.make<void>()
      const direct = InputId.make('private')

      const probe = fault('w.settled=1', () => {
        Deferred.doneUnsafe(checking, Effect.void)

        return true
      })

      yield* submit.pipe(Effect.provideService(Statement.CurrentTransformer, probe))

      yield* Deferred.await(checking)

      yield* execution.submit({ id: target, inputId: direct, text: 'New direction' })

      const events = yield* released

      expect(tagged(events, 'RunCancelled')).toEqual([])

      expect(tagged(events, 'InputAccepted')).toMatchObject([
        { runId: reviewer },
        { runId: reviewer, inputId },
        { runId: reviewer, inputId: direct },
      ])

      expect(provider.requests).toHaveLength(1)
      expect(provider.requestAt(0).messages.at(-1)).toMatchObject({ text: 'New direction' })
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('stop can cancel an accepted Continue during a dispatch storage outage', () =>
  run(
    Effect.gen(function* () {
      const { execution, submit, target, released, provider, debit } = yield* recovery()
      const checking = yield* Deferred.make<void>()

      const probe = fault('w.settled=1', () => {
        Deferred.doneUnsafe(checking, Effect.void)

        return true
      })

      yield* submit.pipe(Effect.provideService(Statement.CurrentTransformer, probe))

      yield* Deferred.await(checking)

      yield* execution.cancel(target, reviewer)

      const events = yield* released

      expect(tagged(events, 'RunCancelled')).toMatchObject([{ runId: reviewer }])
      expect(provider.requests).toEqual([])
      expect(yield* debit).toEqual([[1]])
    }),
  ))
