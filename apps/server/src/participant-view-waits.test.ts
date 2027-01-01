import { expect, test } from 'bun:test'

import { savedWatches } from '@harness/agent-loop/background-waits'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import { InputId, RunId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Effect, Layer } from 'effect'
import { Statement } from 'effect/sql'

import { recordPlans } from '../../../packages/agent-loop/src/event-scan.test-utils.ts'
import {
  accepted,
  ended,
  queued,
  run,
  runId,
} from '../../../packages/thread-runtime/src/thread-lifecycle.fixture.ts'
import { answer, exchange, resume, secret, waiting } from './participant-view-waits.fixture.ts'
import { fromPeer, startedTests } from './thread-requests.events.fixture.ts'

const other = RunId.make('private')
const privateInput = InputId.make('private')
const privateQueued = { ...queued, inputId: privateInput, text: secret }
const privateAccepted = { ...accepted, inputId: privateInput, runId: other }
const privateStart = [privateQueued, privateAccepted, answer(other, secret)]

const privateTurn = [...privateStart, { ...ended, runId: other }]
const lost: ThreadEventData = { _tag: 'CommandSessionClosed', sessionId: 1, runId, reason: 'Lost' }
const confirmed: ThreadEventData = { ...ended, runId: other, waits: [{ id: 1, runId }] }

const watching = Effect.gen(function* () {
  const current = yield* exchange
  const { participant, writer, hold } = current
  const watches = savedWatches(writer)

  yield* watches.save({
    threadId: participant,
    id: 1,
    runId,
    name: 'Checks',
    watch: {
      startedAt: 1,
      deadline: 12_000,
      target: { kind: 'check', command: 'true', interval: 10 },
    },
  })

  yield* hold

  return { ...current, cancel: watches.cancel(participant, 1) }
})

test('cancelling a watch after private admission preserves takeover before and after run end', () =>
  run(
    Effect.gen(function* () {
      const { read, append, cancel, takenOver } = yield* watching

      yield* append(...privateStart)

      expect((yield* read).messages).toEqual(takenOver)
      expect(yield* cancel).toEqual({ room: null })
      expect((yield* read).messages).toEqual(takenOver)

      yield* append({ ...ended, runId: other })

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('cancelling a watch before private admission stays cancelled', () =>
  run(
    Effect.gen(function* () {
      const { read, append, cancel, cancelled } = yield* watching

      yield* append(privateQueued)

      expect(yield* cancel).toEqual({ room: null })

      yield* append(privateAccepted, answer(other, secret), { ...ended, runId: other })

      expect((yield* read).messages).toEqual(cancelled)
    }),
  ))

test('two successive waits publish only the final answer and keep it shareable after rebuild', () =>
  run(
    Effect.gen(function* () {
      const { read, append, message, rebuild, share } = yield* waiting
      const completed = [{ ...message, state: 'Completed', answer: 'Final result' }] as const

      yield* append(...resume(other, 'Interim').slice(0, -1), startedTests(other, 2), {
        ...ended,
        runId: other,
        waits: [{ id: 2, runId: other }],
      })

      expect((yield* read).messages).toEqual([{ ...message, state: 'Waiting' }])
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })

      yield* append(...resume(RunId.make('final'), 'Final result', 2))

      expect((yield* read).messages).toEqual(completed)
      expect(yield* share).toBe('Final result')

      yield* rebuild

      expect((yield* read).messages).toEqual(completed)
      expect(yield* share).toBe('Final result')
    }),
  ))

test('a reused wait ID cannot reopen or supply an answer to a cancelled exchange', () =>
  run(
    Effect.gen(function* () {
      const { read, append, acknowledge, cancelled, rebuild, share } = yield* waiting

      yield* acknowledge

      yield* append(...fromPeer(InputId.make('peer'), other), startedTests(other, 1), {
        ...ended,
        runId: other,
        waits: [{ id: 1, runId: other }],
      })

      expect((yield* read).messages).toEqual(cancelled)

      yield* append(...resume(RunId.make('peer-result'), secret))

      expect((yield* read).messages).toEqual(cancelled)

      yield* rebuild

      expect((yield* read).messages).toEqual(cancelled)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('installing wait continuations preserves the follow-up of a ready command', () =>
  run(
    Effect.gen(function* () {
      const { read, participant, message, rebuild } = yield* waiting
      const reopened = yield* rebuild

      yield* reopened.appendBatch(participant, resume(other))

      expect((yield* read).messages).toEqual([
        { ...message, state: 'Completed', answer: 'Finished' },
      ])
    }),
  ))

test('rebuilding a live wait after private takeover keeps the follow-up private and unshareable', () =>
  run(
    Effect.gen(function* () {
      const { read, participant, append, rebuild, share, takenOver } = yield* waiting

      yield* append(...privateStart, confirmed)

      expect((yield* read).messages).toEqual(takenOver)

      const reopened = yield* rebuild

      expect((yield* read).messages).toEqual(takenOver)

      yield* reopened.appendBatch(participant, resume(RunId.make('after-private'), secret))

      expect((yield* read).messages).toEqual(takenOver)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })

      yield* rebuild

      expect((yield* read).messages).toEqual(takenOver)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('repairing admission tracking during a private run recovers its takeover before run end', () =>
  run(
    Effect.gen(function* () {
      const { read, append, writer, filename, participant, takenOver, share } = yield* waiting

      yield* writer`DROP TRIGGER background_waits_track`

      yield* append(...privateStart)

      const reopened = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)

      expect((yield* read).messages).toEqual(takenOver)

      yield* reopened.appendBatch(participant, [confirmed, ...resume(RunId.make('result'), secret)])

      expect((yield* read).messages).toEqual(takenOver)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('rebuilding a completed wait preserves only its exclusive answer after a peer admission', () =>
  run(
    Effect.gen(function* () {
      const { read, append, rebuild, share, message } = yield* waiting
      const peer = RunId.make('peer')

      yield* append(
        ...fromPeer(InputId.make('peer'), peer),
        answer(peer, secret),
        { ...ended, runId: peer, waits: [{ id: 1, runId }] },
        ...resume(RunId.make('answer')),
        ...privateTurn,
      )

      expect(yield* share).toBe('Finished')

      yield* rebuild

      expect((yield* read).messages).toEqual([
        { ...message, state: 'Completed', answer: 'Finished' },
      ])

      expect(yield* share).toBe('Finished')
    }),
  ))

test('rebuilding a withdrawn wait refuses a later admission of the same receipt', () =>
  run(
    Effect.gen(function* () {
      const { read, append, cancelled, rebuild, share } = yield* waiting
      const events = resume(other, secret)

      yield* append(
        ...events.slice(0, 1),
        { _tag: 'InputWithdrawn', inputId: InputId.make('continuation-1') },
        ...events.slice(1),
      )

      expect((yield* read).messages).toEqual(cancelled)

      yield* rebuild

      expect((yield* read).messages).toEqual(cancelled)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('repairing a missing wait release trigger keeps a wait cancelled before private admission', () =>
  run(
    Effect.gen(function* () {
      const { read, filename, participant, acknowledge, cancelled, writer } = yield* waiting

      yield* writer`DROP TRIGGER background_wait_continuations_release`

      yield* acknowledge

      const reopened = Context.get(yield* Layer.build(ThreadStore.sqlite(filename)), ThreadStore)

      yield* reopened.appendBatch(participant, privateTurn)

      expect((yield* read).messages).toEqual(cancelled)
    }),
  ))

test('a private turn that still observes the original wait stays in control after command loss', () =>
  run(
    Effect.gen(function* () {
      const { read, append, message, takenOver } = yield* waiting

      expect((yield* read).messages).toEqual([{ ...message, state: 'Waiting' }])

      yield* append(...privateStart, confirmed)

      expect((yield* read).messages).toEqual(takenOver)

      yield* append(lost)

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('losing the command during a private turn preserves the earlier takeover', () =>
  run(
    Effect.gen(function* () {
      const { read, append, takenOver, rebuild } = yield* waiting

      yield* append(...privateStart, lost, { ...ended, runId: other })

      expect((yield* read).messages).toEqual(takenOver)

      yield* rebuild

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('a run end confirming the original wait proves a takeover before silent acknowledgement', () =>
  run(
    Effect.gen(function* () {
      const { read, append, acknowledge, takenOver } = yield* waiting

      yield* append(...privateStart, confirmed)

      yield* acknowledge

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('a different wait in the private run cannot undo an earlier acknowledgement', () =>
  run(
    Effect.gen(function* () {
      const { read, append, acknowledge, cancelled } = yield* waiting

      yield* acknowledge

      yield* append(
        ...privateStart,
        startedTests(other, 2),
        { ...ended, runId: other, waits: [{ id: 2, runId: other }] },
        { ...lost, sessionId: 2, runId: other },
      )

      expect((yield* read).messages).toEqual(cancelled)
    }),
  ))

test('a lost command stays cancelled after an unrelated private turn', () =>
  run(
    Effect.gen(function* () {
      const { read, append, cancelled, rebuild, share } = yield* waiting

      yield* append(lost)

      expect((yield* read).messages).toEqual(cancelled)

      yield* append(...privateTurn, ...resume(RunId.make('late'), secret))

      expect((yield* read).messages).toEqual(cancelled)

      yield* rebuild

      expect((yield* read).messages).toEqual(cancelled)
      expect(yield* Effect.flip(share)).toMatchObject({ reason: 'NotFound' })
    }),
  ))

test('acknowledging a wait leaves the directed turn cancelled when a new one starts', () =>
  run(
    Effect.gen(function* () {
      const { conversation, read, append, acknowledge, message, cancelled } = yield* waiting

      yield* acknowledge

      expect((yield* read).messages).toEqual(cancelled)

      const next = InputId.make('next')

      yield* append(
        { ...queued, inputId: next, text: 'Review', conversation },
        { ...accepted, inputId: next, runId: other },
        answer(other, 'Done'),
        { ...ended, runId: other },
      )

      expect((yield* read).messages).toEqual([
        ...cancelled,
        { ...message, inputId: next, text: 'Review', state: 'Completed', answer: 'Done' },
      ])
    }),
  ))

test('a private turn while the background wait is still live takes it over', () =>
  run(
    Effect.gen(function* () {
      const { read, append, takenOver } = yield* waiting

      yield* append(...privateTurn)

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('wait lookups skip unrelated admissions without adding database round trips', () =>
  run(
    Effect.gen(function* () {
      const { read, append, sql, message } = yield* waiting
      const { transformer, plans } = recordPlans()

      const snapshot = Effect.fnUntraced(function* (expected: 'Waiting' | 'TakenOver') {
        let queries = 0

        const view = yield* read.pipe(
          Effect.provideService(Statement.CurrentTransformer, (...args) => {
            queries++

            return transformer(...args)
          }),
        )

        expect(view.messages).toEqual([{ ...message, state: expected }])

        return queries
      })

      const before = yield* snapshot('Waiting')

      yield* append(
        ...Array.from({ length: 100 }, (_, index) => {
          const peer = RunId.make('peer-' + index)

          return [
            ...fromPeer(InputId.make('request-' + index), peer),
            answer(peer, secret),
            { ...ended, runId: peer },
          ]
        }).flat(),
      )

      expect(yield* snapshot('Waiting')).toBe(before)

      const steps = yield* plans(sql)

      expect(steps.filter((step) => step.includes('thread_events_input_receipt'))).toEqual([])

      expect(steps.join('\n')).toMatch(
        /USING PRIMARY KEY \(thread_id=\? AND id=\? AND run_id=\?\)/u,
      )

      yield* append(...privateStart, confirmed, lost)

      expect(yield* snapshot('TakenOver')).toBe(before)
    }),
  ))
