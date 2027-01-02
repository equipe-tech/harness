import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { BoardReceipt, BoardPage } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { PendingQuestion } from '@harness/contracts/workspace-rpc'
import { Effect, Schema, Stream } from 'effect'

import { answer, pendingQuestion, rejected } from './board-consent.fixture.ts'
import { opening, plan, proposed, turn } from './board-expansion.fixture.ts'
import { reply, run, tagged, threadProject } from './scenario.test-utils.ts'
import { planningServer } from './team-board.fixture.ts'
import { names, completed, runsEnded } from './thread-requests.fixture.ts'

const read = turn('board', 'read', {})
const retry = turn('start_peers', 'retry', proposed)
const smaller = { revision: 2, peers: proposed.peers.slice(0, 1) }
const approve = { _tag: 'Answered', answers: [{ choices: ['Start these peers'] }] } as const
const decline = { _tag: 'Answered', answers: [{ choices: ['Do not start them'] }] } as const

const correction = (text: string) =>
  ({ _tag: 'Answered', answers: [{ choices: [], text }] }) as const

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardPage))

type Server = Effect.Success<ReturnType<typeof opening>>

const afterDecision = Effect.fnUntraced(function* (server: Server) {
  const { execution, id, database, store } = server

  yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

  const events = yield* store.read(id)

  expect(tagged(events, 'QuestionAsked')).toHaveLength(2)
  expect(tagged(events, 'ThreadRequested')).toEqual([])

  const current = yield* pendingQuestion({ database, source: id }, server)

  expect(current.toolCallId).not.toBe(server.pending.toolCallId)
  expect(current.runId).toBe(server.pending.runId)

  return current
})

const authorize = Effect.fnUntraced(function* (server: Server, current: PendingQuestion) {
  const { pending, id, execution } = server
  const stale = { ...answer(id, pending, approve), inputId: InputId.make('old-choice') }

  expect(yield* rejected(server, stale)).toBe('InvalidInput')

  const approval = { ...answer(id, current, approve), inputId: InputId.make('approve-revision') }

  yield* execution.submit(approval)

  const events = yield* runsEnded(server, id, 1)
  const questions = tagged(events, 'QuestionAsked')

  expect(tagged(events, 'InputAccepted')).toHaveLength(1)

  expect(tagged(events, 'QuestionAnswered').map((event) => event.teamQuestionSequence)).toEqual(
    questions.map((q) => q.sequence),
  )

  return events
})

test.each([
  { decision: 'refusal', reply: decline },
  { decision: 'dismissal', reply: { _tag: 'Dismissed' } as const },
])('a $decision closes peer starts but leaves the original plan usable', ({ reply }) =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(
        read,
        retry,
        turn('start_peers', 'other', smaller),
        turn('work_board', 'claim', { revision: 2, action: { _tag: 'Claim' } }),
      )

      const { id, pending, execution, provider } = server

      yield* execution.submit(answer(id, pending, reply))

      const events = yield* runsEnded(server, id, 1)
      const calls = names(provider.requestAt(3))

      expect(calls).toContain('board')
      expect(calls).toContain('work_board')
      expect(calls).not.toContain('start_peers')

      const original = receipt(completed(provider.requestAt(1), 'open'))
      const task = receipt(completed(provider.requestAt(2), 'create')).task
      const last = provider.requestAt(7)

      expect(snapshot(completed(last, 'read'))).toMatchObject({
        objective: original.objective,
        revision: 2,
        ready: [task],
      })

      expect(receipt(completed(last, 'claim'))).toMatchObject({
        objective: original.objective,
        task,
        revision: 3,
      })

      expect(tagged(events, 'QuestionAsked')).toHaveLength(1)
      expect(tagged(events, 'ThreadRequested')).toEqual([])
    }),
  ),
)

test('a correction keeps the plan and asks again about only the revised batch', () =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(
        read,
        turn('start_peers', 'revised', smaller),
        turn('start_peers', 'start', smaller),
      )

      const { id, pending, execution, provider } = server

      yield* execution.submit(answer(id, pending, correction('Only the first peer')))

      const current = yield* afterDecision(server)

      expect(names(provider.requestAt(3))).toContain('board')
      expect(snapshot(completed(provider.requestAt(4), 'read')).revision).toBe(2)
      expect(current.questions[0]?.preview).toContain('Investigator')
      expect(current.questions[0]?.preview).not.toContain('Reviewer')

      const events = yield* authorize(server, current)

      expect(tagged(events, 'ThreadRequested')).toMatchObject([{ title: 'Investigator' }])
    }),
  ))

test('a restart with a corrected proposal rejects the old choice and starts only the revised peer', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* threadProject
      const { id, database } = fixture
      const thread = { database, source: id }

      const saved = yield* Effect.gen(function* () {
        const server = yield* planningServer(fixture, [
          ...plan,
          turn('start_peers', 'update', smaller),
        ])

        const { execution } = server

        yield* execution.submit({ id, inputId: InputId.make('team'), text: 'Form a team.' })

        yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

        const original = yield* pendingQuestion(thread, server)

        yield* execution.submit({
          ...answer(id, original, correction('Only the first peer')),
          inputId: InputId.make('edit'),
        })

        yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

        const updated = yield* pendingQuestion(thread, server)

        expect(updated.toolCallId).not.toBe(original.toolCallId)
        expect(tagged(yield* server.store.read(id), 'ThreadRequested')).toHaveLength(0)

        return { original, updated }
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)

      yield* Effect.gen(function* () {
        const server = yield* planningServer(fixture, [
          read,
          turn('start_peers', 'confirmed', smaller),
          reply('Requested.'),
        ])

        const { execution, provider } = server

        expect(yield* pendingQuestion(thread, server)).toEqual(saved.updated)

        expect(
          yield* rejected(server, {
            ...answer(id, saved.original, approve),
            inputId: InputId.make('old'),
          }),
        ).toBe('InvalidInput')

        const request = { ...answer(id, saved.updated, approve), inputId: InputId.make('confirm') }

        yield* execution.submit(request)

        const events = yield* runsEnded(server, id, 1)

        expect(yield* execution.submit(request)).toBe(request.inputId)
        expect(tagged(events, 'QuestionAsked')).toHaveLength(2)
        expect(tagged(events, 'ThreadRequested')).toMatchObject([{ title: 'Investigator' }])
        expect(tagged(events, 'InputAccepted')).toHaveLength(1)

        const last = provider.requestAt(2)
        const board = snapshot(completed(last, 'read'))

        expect(board).toMatchObject({ revision: 2, tasks: [{ title: 'Reproduce' }] })

        expect(receipt(completed(last, 'confirmed'))).toMatchObject({
          objective: board.objective,
          revision: 3,
        })
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)
    }),
  ))
