import { expect, test } from 'bun:test'

import { threadDatabaseReader } from '@harness/agent-loop/thread-database'
import { InputId, ResponseId, RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Context, Effect, Layer } from 'effect'
import { SqlClient, Statement } from 'effect/sql'

import {
  accepted,
  ended,
  fixture,
  inputId,
  queued,
  run,
  runId,
} from '../../../packages/thread-runtime/src/thread-lifecycle.fixture.ts'
import { participantView } from './participant-view.ts'
import { fromPeer, startedTests } from './thread-requests.events.fixture.ts'

const participant = ThreadId.make('0282768a-00d7-4394-a2b1-e946ab29dcaa')
const secret = 'PRIVATE_SENTINEL'
const other = RunId.make('private')
const privateInput = InputId.make('private')

const answer = (run: RunId, text: string): ThreadEventData => ({
  _tag: 'ItemCompleted',
  runId: run,
  responseId: ResponseId.make('final'),
  item: { _tag: 'AssistantText', text },
})

const privateStart: ReadonlyArray<ThreadEventData> = [
  { ...queued, inputId: privateInput, text: secret },
  { ...accepted, inputId: privateInput, runId: other },
  answer(other, secret),
]

const privateTurn = [...privateStart, { ...ended, runId: other }]
const lost: ThreadEventData = { _tag: 'CommandSessionClosed', sessionId: 1, runId, reason: 'Lost' }
const confirmed: ThreadEventData = { ...ended, runId: other, waits: [{ id: 1, runId }] }

const waiting = Effect.gen(function* () {
  const { catalog, id: conversation, filename, store } = yield* fixture

  yield* catalog.participants.place(
    {
      conversation,
      id: participant,
      title: 'Review',
      model: 'fixture',
      thinking: 'low',
      speed: 'standard',
    },
    { cwd: '/project', project: '/project', systemPrompt: '' },
  )

  const sql = Context.get(yield* Layer.build(threadDatabaseReader(filename)), SqlClient.SqlClient)

  const append = (...events: ReadonlyArray<ThreadEventData>) =>
    store.appendBatch(participant, events)

  yield* append(
    { ...queued, text: 'Check', conversation },
    accepted,
    startedTests(runId, 1),
    answer(runId, secret),
    { ...ended, waits: [{ id: 1, runId }] },
  )

  return {
    conversation,
    read: participantView(sql, conversation),
    append,
    acknowledge: store.acknowledgeWait(participant, 1),
  }
})

const message = { participant, inputId, text: 'Check', at: 0 }
const cancelled = [{ ...message, state: 'Cancelled' }] as const
const takenOver = [{ ...message, state: 'TakenOver' }] as const

test('a private turn that still observes the original wait stays in control after command loss', () =>
  run(
    Effect.gen(function* () {
      const { read, append } = yield* waiting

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
      const { read, append } = yield* waiting

      yield* append(...privateStart, lost, { ...ended, runId: other })

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('a run end confirming the original wait proves a takeover before silent acknowledgement', () =>
  run(
    Effect.gen(function* () {
      const { read, append, acknowledge } = yield* waiting

      yield* append(...privateStart, confirmed)

      yield* acknowledge

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('a different wait in the private run cannot undo an earlier acknowledgement', () =>
  run(
    Effect.gen(function* () {
      const { read, append, acknowledge } = yield* waiting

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
      const { read, append } = yield* waiting

      yield* append(lost)

      expect((yield* read).messages).toEqual(cancelled)

      yield* append(...privateTurn)

      expect((yield* read).messages).toEqual(cancelled)
    }),
  ))

test('acknowledging a wait leaves the directed turn cancelled when a new one starts', () =>
  run(
    Effect.gen(function* () {
      const { conversation, read, append, acknowledge } = yield* waiting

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
      const { read, append } = yield* waiting

      yield* append(...privateTurn)

      expect((yield* read).messages).toEqual(takenOver)
    }),
  ))

test('unrelated admissions never add database round trips while waiting', () =>
  run(
    Effect.gen(function* () {
      const { read, append } = yield* waiting

      const snapshot = Effect.fnUntraced(function* (expected: 'Waiting' | 'TakenOver') {
        let queries = 0

        const view = yield* read.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            queries++

            return Effect.succeed(statement)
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

      yield* append(...privateStart, confirmed, lost)

      expect(yield* snapshot('TakenOver')).toBe(before)
    }),
  ))
