import { expect, test } from 'bun:test'

import { coordinationScope, invitationRun, planningOrigin } from '@harness/agent-loop/run-authority'
import { pendingInput } from '@harness/agent-loop/thread-projections'
import { followRequest } from '@harness/agent-loop/thread-requests'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect } from 'effect'

import { waitingForAgent } from './agent-delivery.ts'
import { reviewer } from './board-dispatch.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import {
  charged,
  continuation,
  inputId,
  parkReady,
  readyPeer,
  recovery,
  wake,
} from './board-wake-dispatch.fixture.ts'
import { pollUntil, reply, run, startedInput, tagged } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { ended, userStops } from './thread-requests.events.fixture.ts'
import { completed, names } from './thread-requests.fixture.ts'

test.each([
  { stopRun: false, runs: [RunId.make('planning')], cancellations: 0, invite: true },
  { stopRun: true, runs: [], cancellations: 1, invite: false },
])(
  'a Full wake resumes on its paid receipt unless stopped (stop=$stopRun)',
  ({ stopRun, runs, cancellations, invite }) =>
    run(
      Effect.gen(function* () {
        const preparing = yield* Deferred.make<void>()
        const proceed = yield* Deferred.make<void>()

        const gate = Deferred.succeed(preparing, undefined).pipe(
          Effect.andThen(Deferred.await(proceed)),
        )

        const room = yield* recovery(gate)
        const { store, source, plan, asSource, board, execution, provider, debit } = room
        const wait = plan('control')
        const { runId } = wait

        yield* asSource(parkReady(room, wait))

        expect(yield* asSource(board.resumeBoard(wait))).toBe(true)
        expect(yield* debit).toEqual([[2]])

        yield* execution.submit({ id: source, inputId, text: '', continuation: true })

        yield* Deferred.await(preparing)

        if (stopRun) {
          yield* store.append(source, userStops(runId))
        }

        yield* Deferred.succeed(proceed, undefined)

        const events = yield* pollUntil(store.read(source), () => !execution.agentBusy(source))

        expect(provider.requests.map((request) => request.runId)).toEqual([...runs])
        expect(provider.requests.flatMap(names).includes('invite_peer')).toBe(invite)
        expect(tagged(events, 'RunCancelled')).toHaveLength(cancellations)
        expect(coordinationScope(events, runId)).toBe('Full')
        expect(yield* debit).toEqual([[2]])
      }),
    ),
)

test('a queued Continue and the saved Board receipt survive server restart together', () =>
  run(
    Effect.gen(function* () {
      const { source, target, store, identity, database, directory, sql, objective, receipt } =
        yield* charged

      yield* store.append(source, ended(identity.runId))

      yield* store.append(target, continuation)

      const server = yield* planningServer({ database, directory, id: target }, [
        turn('board', 'read', {}),
        turn('work_board', 'claim', { revision: 3, action: { _tag: 'Claim' } }),
        reply('Private review'),
      ])

      const sent = yield* pollUntil(
        store.read(source),
        (events) =>
          tagged(events, 'ThreadRequestClosed').length > 0 && !server.execution.agentBusy(target),
      )

      expect(tagged(sent, 'ThreadRequestClosed')).toMatchObject([{ status: 'completed' }])
      expect(JSON.stringify(sent)).not.toContain('Private review')
      expect(tagged(sent, 'ThreadRequested')).toHaveLength(1)
      expect(server.provider.requests).toHaveLength(3)
      expect(server.provider.requestAt(0).runId).toBe(reviewer)
      expect(names(server.provider.requestAt(0))).not.toContain('invite_peer')
      expect(completed(server.provider.requestAt(1), 'read')).toContain(objective)
      expect(completed(server.provider.requestAt(2), 'claim')).toContain('"attempt"')

      expect(
        yield* sql`SELECT input_id,run_id FROM board_runs WHERE thread_id=${target}`.values,
      ).toEqual([[receipt.inputId, reviewer]])

      expect(pendingInput(yield* store.read(target))).toEqual([])
      expect(yield* sql`SELECT count(*) FROM room_wakes WHERE id<0`.values).toEqual([[1]])
    }),
  ))

test('a withdrawal while preparing Continue retires the admitted run rather than replaying it', () =>
  run(
    Effect.gen(function* () {
      const preparing = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const gate = Deferred.succeed(preparing, undefined).pipe(
        Effect.andThen(Deferred.await(proceed)),
      )

      const { submit, released, withdraw, provider, turns, debit } = yield* recovery(gate)

      yield* submit

      yield* Deferred.await(preparing)

      yield* withdraw

      yield* Deferred.succeed(proceed, undefined)

      const events = yield* released

      expect(turns).toEqual([])
      expect(provider.requests).toEqual([])
      expect(pendingInput(events)).toEqual([])
      expect(tagged(events, 'RunCancelled')).toMatchObject([{ runId: reviewer }])
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('cancelling a charged run retires its queued continuation with it', () =>
  run(
    Effect.gen(function* () {
      const { execution, target, store, released, provider, debit } = yield* recovery()

      yield* store.append(target, continuation)

      yield* execution.cancel(target, reviewer)

      const events = yield* released

      expect(pendingInput(events)).toEqual([])
      expect(tagged(events, 'RunCancelled')).toMatchObject([{ runId: reviewer }])
      expect(provider.requests).toEqual([])
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('withdrawing the invitation after admission and during request preparation prevents dispatch', () =>
  run(
    Effect.gen(function* () {
      const preparing = yield* Deferred.make<void>()
      const proceed = yield* Deferred.make<void>()

      const gate = Deferred.succeed(preparing, undefined).pipe(
        Effect.andThen(Deferred.await(proceed)),
      )

      const { resume, released, withdraw, sql, provider, turns, debit } = yield* recovery(gate)

      yield* resume

      yield* Deferred.await(preparing)

      yield* withdraw

      expect(yield* sql`SELECT state FROM board_waits`.values).toEqual([['Cancelled']])

      yield* Deferred.succeed(proceed, undefined)

      const events = yield* released

      expect(turns).toEqual([])
      expect(provider.requests).toEqual([])
      expect(tagged(events, 'RunEnded')).toEqual([])
      expect(tagged(events, 'RunPaused')).toEqual([])
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test.each(['submit', 'restart'])(
  'Continue after charge resumes the invited run once on %s',
  (mode) =>
    run(
      Effect.gen(function* () {
        const { target, store, submit, resume, released, provider, debit } = yield* recovery()

        if (mode === 'restart') {
          yield* store.append(target, continuation)

          yield* resume
        } else {
          yield* submit
        }

        const events = yield* released

        expect(pendingInput(events)).toEqual([])

        expect(tagged(events, 'InputAccepted')).toMatchObject([
          { runId: reviewer },
          { inputId, runId: reviewer },
        ])

        expect(coordinationScope(events, reviewer)).toBe('Notices')
        expect(provider.requests).toHaveLength(1)
        expect(provider.requestAt(0).runId).toBe(reviewer)
        expect(completed(provider.requestAt(0), wake.toolCallId)).toContain('"until":"Ready"')
        expect(names(provider.requestAt(0))).not.toContain('start_thread')
        expect(tagged(events, 'RunEnded')).toMatchObject([{ runId: reviewer }])
        expect(yield* debit).toEqual([[1]])
      }),
    ),
)

test('Continue does not save an input when the invitation was withdrawn', () =>
  run(
    Effect.gen(function* () {
      const { withdraw, submit, released, provider, debit } = yield* recovery()

      yield* withdraw

      expect(yield* Effect.flip(submit)).toMatchObject({ reason: 'InvalidInput' })

      const events = yield* released

      expect(pendingInput(events)).toEqual([])
      expect(tagged(events, 'InputQueued')).toHaveLength(1)
      expect(provider.requests).toEqual([])
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('an indirect input id cannot smuggle a queued continuation into a paid wake', () =>
  run(
    Effect.gen(function* () {
      const { execution, target, released } = yield* recovery()

      const input = {
        id: target,
        inputId: InputId.make('room:continue'),
        text: '',
        continuation: true,
      } as const

      expect(yield* Effect.flip(execution.submit(input))).toMatchObject({ reason: 'InvalidInput' })
      expect(pendingInput(yield* released)).toEqual([])
    }),
  ))

test('a saved Continue cannot bypass a withdrawn invitation or block retirement', () =>
  run(
    Effect.gen(function* () {
      const { target, store, withdraw, resume, released, provider, debit } = yield* recovery()

      yield* store.append(target, continuation)

      yield* withdraw

      yield* resume

      const events = yield* released

      expect(pendingInput(events)).toEqual([])
      expect(tagged(events, 'InputAccepted')).toHaveLength(1)
      expect(provider.requests).toEqual([])
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('a private message enters the paid run once together with an earlier Board Continue', () =>
  run(
    Effect.gen(function* () {
      const { store, target, execution, released, provider, debit } = yield* recovery()
      const privateInput = InputId.make('dm')

      yield* store.append(target, continuation)

      yield* execution.submit({ id: target, inputId: privateInput, text: 'Work in private.' })

      const events = yield* released

      expect(pendingInput(events)).toEqual([])
      expect(tagged(events, 'RunCancelled')).toEqual([])
      expect(tagged(events, 'InputWithdrawn')).toEqual([])

      expect(tagged(events, 'InputAccepted')).toMatchObject([
        { runId: reviewer },
        { inputId, runId: reviewer },
        { inputId: privateInput, runId: reviewer },
      ])

      const request = provider.requestAt(0)

      expect(provider.requests).toHaveLength(1)
      expect(request.runId).toBe(reviewer)
      expect(completed(request, wake.toolCallId)).toContain('"until":"Ready"')

      expect(
        request.messages.filter(
          (entry) => entry._tag === 'UserMessage' && entry.text === 'Work in private.',
        ),
      ).toHaveLength(1)

      expect(yield* debit).toEqual([[1]])
    }),
  ))

test('only a verified Board Continue preserves the original invitation and private input brings the access of the user', () =>
  run(
    Effect.gen(function* () {
      const { store, target, accepted, receipt, charge } = yield* readyPeer

      yield* charge

      const events = yield* store.read(target)
      const queued = { ...continuation, sequence: 7, recordedAt: 0 }
      const took = { ...accepted, inputId, sequence: 8, recordedAt: 0 }
      const resumed = [...events, queued, took]
      const status = (history: typeof events) => followRequest(receipt.inputId, history)

      expect(status(resumed)).toMatchObject({ _tag: 'Running', inputId: receipt.inputId })
      expect(invitationRun(resumed, reviewer)?.takeover).toBeUndefined()

      expect(planningOrigin(resumed, target, reviewer)).toMatchObject({
        inputId: receipt.inputId,
        kind: 'Invitation',
      })

      const privateInput = startedInput(InputId.make('private'), reviewer, 'private')

      const later = [
        ...resumed,
        ...privateInput.map((event, index) => ({ ...event, sequence: index + 9, recordedAt: 0 })),
      ]

      expect(status([...events.slice(0, 2), queued, took])).toMatchObject({ status: 'taken_over' })

      expect(status([...events, { ...queued, text: 'Other work' }, took])).toMatchObject({
        status: 'taken_over',
      })

      expect(status(later)).toMatchObject({ status: 'taken_over' })
      expect(invitationRun(later, reviewer)?.takeover).toBe(10)

      expect(planningOrigin(later, target, reviewer)).toMatchObject({
        inputId: receipt.inputId,
        kind: 'User',
        source: null,
        directed: true,
        mayCoordinate: false,
      })
    }),
  ))

test('an unrelated consumed signal cannot substitute for the one committed with the result', () =>
  run(
    Effect.gen(function* () {
      const { sql, resume, released, provider, debit } = yield* recovery()

      yield* sql`UPDATE board_signals SET revision=revision+1 WHERE state='Consumed'`

      yield* resume

      yield* released

      expect(provider.requests).toHaveLength(0)
      expect(yield* debit).toEqual([[1]])
    }),
  ))

test.each(['tool_call_id', 'sequence', 'request'])(
  'a consumed wait cannot lend another %s its authority',
  (field) =>
    run(
      Effect.gen(function* () {
        const { sql, resume, released, provider, debit } = yield* recovery()

        yield* sql`UPDATE board_waits SET ${sql(field)}=${field === 'sequence' ? 7 : 'other'}`

        yield* resume

        yield* released

        expect(provider.requests).toEqual([])
        expect(yield* debit).toEqual([[1]])
      }),
    ),
)

test('only the sole explicit continuation can accompany a consumed signal', () =>
  run(
    Effect.gen(function* () {
      const { store, target, receipt } = yield* charged
      const saved = yield* store.read(target)
      const queued = { ...continuation, sequence: 7, recordedAt: 0 }
      const events = [...saved, queued]
      const { continuation: _continue, ...empty } = queued

      expect(waitingForAgent(events, wake)).toBe(true)
      expect(waitingForAgent(events, { ...wake, toolCallId: ToolCallId.make('other') })).toBe(false)
      expect(waitingForAgent([...saved, empty], wake)).toBe(false)
      expect(waitingForAgent([...saved, { ...queued, origin: receipt.origin }], wake)).toBe(false)
      expect(waitingForAgent([...saved, { ...queued, background: [] }], wake)).toBe(false)
      expect(waitingForAgent([...saved, { ...queued, text: 'replace' }], wake)).toBe(false)

      expect(
        waitingForAgent([...events, { ...queued, inputId: InputId.make('second') }], wake),
      ).toBe(false)
    }),
  ))
