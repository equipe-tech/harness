import { expect, test } from 'bun:test'

import { savePost } from '@harness/agent-loop/room-posts'
import { residentDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { BoardReceipt, BoardPage } from '@harness/contracts/board'
import { InputId, RunId } from '@harness/contracts/ids'
import { RoomPostId } from '@harness/contracts/room'
import type { PendingQuestion } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'

import {
  answer,
  approved,
  ask,
  grouped,
  pendingQuestion,
  proposal,
  rejected,
} from './board-consent.fixture.ts'
import { opening, plan, proposed, turn } from './board-expansion.fixture.ts'
import { run, tagged, resultOf, reply } from './scenario.test-utils.ts'
import { goal, planningServer } from './team-board.fixture.ts'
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

  const expected = yield* Effect.fromNullishOr(
    questions[1]?.team?.expansion?.placements.map(({ target }) => target),
  )

  expect(tagged(events, 'ThreadRequested').map(({ target }) => target)).toEqual(expected)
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

test('a correction keeps the plan and asks once for only the revised readers', () =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(
        read,
        retry,
        turn('start_peers', 'revised', smaller),
        turn('start_peers', 'start', smaller),
      )

      const { id, pending, execution, provider } = server

      yield* execution.submit(answer(id, pending, correction('Only the first peer')))

      const current = yield* afterDecision(server)

      expect(names(provider.requestAt(3))).toContain('board')
      expect(resultOf(provider.requestAt(5), 'retry')?.outcome._tag).toBe('Failed')
      expect(current.questions[0]?.preview).toContain('Investigator')
      expect(current.questions[0]?.preview).not.toContain('Reviewer')

      const events = yield* authorize(server, current)

      expect(tagged(events, 'ThreadRequested')).toMatchObject([{ title: 'Investigator' }])

      expect(tagged(events, 'QuestionAsked').map((q) => q.team?.expansion?.objective)).toEqual([
        receipt(completed(provider.requestAt(1), 'open')).objective,
        snapshot(completed(provider.requestAt(4), 'read')).objective,
      ])
    }),
  ))

test('a stale yes is not recorded and the user can request an updated audience on the same plan', () =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(read, retry, turn('start_peers', 'start', proposed))
      const { database, id, execution, pending, provider, store, history } = server

      const sql = Context.get(
        yield* Layer.build(threadDatabaseWriter(database)),
        SqlClient.SqlClient,
      )

      yield* savePost(sql, {
        threadId: id,
        runId: RunId.make('post'),
        post: RoomPostId.make('posts'),
        text: 'A new finding',
      })

      const stale = answer(id, pending, approve)

      expect(yield* rejected(server, stale)).toBe('TeamProposalChanged')
      expect(yield* rejected(server, stale)).toBe('TeamProposalChanged')
      expect(yield* pendingQuestion({ database, source: id }, server)).toEqual(pending)
      expect(yield* store.read(id)).toEqual(history)
      expect(provider.requests).toHaveLength(3)

      yield* execution.submit({
        ...answer(id, pending, correction('Update the proposal')),
        inputId: InputId.make('refresh'),
      })

      const current = yield* afterDecision(server)

      expect(current.questions[0]?.preview).not.toBe(pending.questions[0]?.preview)

      const events = yield* authorize(server, current)

      expect(tagged(events, 'QuestionAsked').map((q) => q.team?.audience.sequence)).toEqual([0, 1])
      expect(tagged(events, 'ThreadRequested')).toHaveLength(2)
    }),
  ))

test.each([
  {
    kind: 'explicit defaults',
    peers: proposed.peers.map((peer) => ({
      ...peer,
      model: 'stub',
      thinking: 'low',
      speed: 'standard',
    })),
  },
  { kind: 'reordered peers', peers: [...proposed.peers].reverse() },
])('a correction never prompts again for the same effective batch with $kind', ({ peers }) =>
  run(
    Effect.gen(function* () {
      const server = yield* opening(turn('start_peers', 'same', { revision: 2, peers }), read)
      const { execution, id, pending, store, provider } = server

      yield* execution.submit(answer(id, pending, correction('Only the first peer')))

      yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

      const events = yield* store.read(id)

      expect(tagged(events, 'ThreadRequested')).toEqual([])
      expect(tagged(events, 'QuestionAsked')).toHaveLength(1)
      expect(resultOf(provider.requestAt(4), 'same')?.outcome._tag).toBe('Failed')
      expect(snapshot(completed(provider.requestAt(5), 'read')).revision).toBe(2)
    }),
  ),
)

test('restart with a corrected proposal preserves formation, rejects the old choice and starts only the revised peer', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source: id, database, sql } = room

      const saved = yield* Effect.gen(function* () {
        const server = yield* planningServer(room, [
          proposal,
          ...plan,
          turn('start_peers', 'update', smaller),
        ])

        const { pending: formation } = yield* ask(server, room)
        const { execution } = server

        yield* execution.submit(answer(id, formation, approved))

        yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

        const original = yield* pendingQuestion(room, server)

        yield* execution.submit({
          ...answer(id, original, correction('Only the first peer')),
          inputId: InputId.make('edit'),
        })

        yield* execution.follow({ id, after: 0, resume: false }).pipe(Stream.runDrain)

        const updated = yield* pendingQuestion(room, server)

        expect(updated.toolCallId).not.toBe(original.toolCallId)
        expect(tagged(yield* server.store.read(id), 'ThreadRequested')).toHaveLength(0)

        return { original, updated }
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)

      yield* Effect.gen(function* () {
        const server = yield* planningServer(room, [
          turn('open_team', 'replay', goal),
          read,
          turn('start_peers', 'confirmed', smaller),
          reply('Requested.'),
        ])

        const { execution, provider } = server

        expect(yield* pendingQuestion(room, server)).toEqual(saved.updated)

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
        expect(tagged(events, 'QuestionAsked')).toHaveLength(3)
        expect(tagged(events, 'ThreadRequested')).toMatchObject([{ title: 'Investigator' }])
        expect(tagged(events, 'InputAccepted')).toHaveLength(1)

        const last = provider.requestAt(3)
        const original = receipt(completed(last, 'replay'))

        expect(snapshot(completed(last, 'read'))).toMatchObject({
          objective: original.objective,
          revision: 2,
          tasks: [{ title: 'Reproduce' }],
        })

        expect(yield* sql`SELECT id,revision FROM board_objectives`.values).toEqual([
          [original.objective, 3],
        ])
      }).pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)
    }),
  ))
