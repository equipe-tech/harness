import { expect, test } from 'bun:test'

import { residentDatabaseWorkers, threadDatabaseWriter } from '@harness/agent-loop/thread-database'
import { ThreadStore } from '@harness/agent-loop/thread-store'
import type { BoardStart } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { Deferred, Effect, Fiber } from 'effect'
import { SqlClient } from 'effect/sql'

import { post } from './board-consent.fixture.ts'
import { opened } from './board-dispatch.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { run, tagged } from './scenario.test-utils.ts'

const decision = { _tag: 'Answered', answers: [{ choices: ['Start these peers'] }] } as const

const pending = Effect.gen(function* () {
  const room = yield* opened
  const { board, asSource, source, store, objective, group, project, plan } = room
  const call = plan('propose')
  const { runId, toolCallId } = call
  const title = 'Reviewer'
  const task = 'Check the import'
  const command: BoardStart = { revision: 1, peers: [{ title, task, checkout: 'current' }] }

  yield* post(room, 'Earlier')

  const result = yield* asSource(
    board.startPeers(call, command, true, {
      objective,
      command,
      placements: [
        {
          title,
          target: ThreadId.make('reviewer'),
          create: {
            inputId: InputId.make('invitation:reviewer'),
            project,
            group,
            text: task,
            checkout: { _tag: 'Current' },
            model: 'stub',
            thinking: 'low',
            speed: 'standard',
          },
        },
      ],
    }),
  )

  if (result._tag !== 'Confirm') {
    return yield* Effect.die('Missing peer proposal')
  }

  yield* store.append(source, {
    _tag: 'QuestionAsked',
    runId,
    toolCallId,
    questions: [result.question],
    team: result.proposal,
  })

  const before = yield* store.read(source)
  const question = yield* Effect.fromNullishOr(tagged(before, 'QuestionAsked').at(-1))
  const peerProposal = yield* Effect.fromNullishOr(question.team)
  const text = replyText(question.questions, decision)

  const batch = [
    {
      _tag: 'QuestionAnswered',
      runId,
      toolCallId,
      inputId: InputId.make('decision'),
      text,
      reply: decision,
      teamQuestionSequence: question.sequence,
    },
    { _tag: 'ToolCallFinished', runId, toolCallId, outcome: { _tag: 'Completed', content: text } },
  ] as const

  const approve = (writer: ThreadStore['Service'], proposal = peerProposal) =>
    writer.appendBatch(source, batch, undefined, {
      coordination: { source, peerProposal: proposal },
    })

  return { ...room, before, approve, peerProposal, batch }
})

test.each(['direct', 'resident'])(
  'the %s writer refuses a queued peer approval if the Board changes before append',
  (mode) =>
    run(
      Effect.gen(function* () {
        const { source, database, before, approve } = yield* pending

        const check = Effect.gen(function* () {
          const store = yield* ThreadStore
          const sql = yield* SqlClient.SqlClient
          const held = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()

          const change = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* Deferred.succeed(held, undefined)

                yield* Deferred.await(release)

                yield* sql`UPDATE team_boards SET revision = revision + 1`
              }),
            )
            .pipe(Effect.forkChild)

          yield* Deferred.await(held)

          const answer = yield* approve(store).pipe(Effect.forkChild({ startImmediately: true }))

          yield* Deferred.succeed(release, undefined)

          yield* Fiber.join(change)

          expect(yield* Fiber.join(answer)).toEqual([])
          expect(yield* store.read(source)).toEqual(before)
        }).pipe(Effect.provide([ThreadStore.sqlite(database), threadDatabaseWriter(database)]))

        yield* mode === 'resident'
          ? check.pipe(Effect.provide(residentDatabaseWorkers(database)))
          : check
      }),
    ),
)

test('a later Room post invalidates approval without changing either Board revision', () =>
  run(
    Effect.gen(function* () {
      const room = yield* pending
      const { source, store, approve, before } = room

      yield* post(room, 'Later')

      expect(yield* approve(store)).toEqual([])
      expect(yield* store.read(source)).toEqual(before)
    }),
  ))

test('approval needs the original access and closes the exact question only once', () =>
  run(
    Effect.gen(function* () {
      const { source, store, approve, before, allow } = yield* pending

      yield* allow(false)

      expect(yield* approve(store)).toEqual([])
      expect(yield* store.read(source)).toEqual(before)

      yield* allow(true)

      expect(yield* approve(store)).toMatchObject([
        { _tag: 'QuestionAnswered', reply: decision },
        { _tag: 'ToolCallFinished', outcome: { _tag: 'Completed' } },
      ])

      expect(yield* approve(store)).toEqual([])

      expect((yield* store.read(source)).slice(before.length).map(({ _tag }) => _tag)).toEqual([
        'QuestionAnswered',
        'ToolCallFinished',
      ])
    }),
  ))

test('a roster of the same size cannot substitute a different reader', () =>
  run(
    Effect.gen(function* () {
      const { source, store, approve, before, peerProposal } = yield* pending

      const changed = approve(store, {
        ...peerProposal,
        audience: { ...peerProposal.audience, members: [source, ThreadId.make('other')] },
      })

      expect(yield* changed).toEqual([])
      expect(yield* store.read(source)).toEqual(before)
    }),
  ))

test('missing Board storage fails peer approval without blocking unrelated coordination', () =>
  run(
    Effect.gen(function* () {
      const { batch, peerProposal } = yield* pending
      const { source, store } = yield* deliveryRoom

      const approval = store.appendBatch(source, batch, undefined, {
        coordination: { source, peerProposal },
      })

      expect(yield* Effect.flip(approval)).toMatchObject({
        _tag: 'ThreadStoreError',
        operation: 'append',
      })

      expect(yield* store.read(source)).toEqual([])

      const cancel = store.appendBatch(
        source,
        [{ _tag: 'RunCancelled', runId: batch[0].runId }],
        undefined,
        { coordination: { source } },
      )

      expect(yield* cancel).toMatchObject([{ _tag: 'RunCancelled' }])
    }),
  ))

test('a fresh audience cannot authorize an earlier peer question', () =>
  run(
    Effect.gen(function* () {
      const room = yield* pending
      const { source, store, approve, before, peerProposal } = room

      yield* post(room, 'Later')

      const refreshed = approve(store, {
        ...peerProposal,
        audience: { ...peerProposal.audience, sequence: 2 },
      })

      expect(yield* refreshed).toEqual([])
      expect(yield* store.read(source)).toEqual(before)
    }),
  ))

test.each([
  ['the objective advances alone', 'UPDATE board_objectives SET revision = revision + 1'],
  ['the owner changes', "UPDATE board_objectives SET origin = 'other'"],
  ['the objective pauses', 'UPDATE board_objectives SET paused = 1'],
  ['the run is revoked', 'UPDATE board_runs SET revoked = 1'],
  ['the run binding is lost', 'DELETE FROM board_runs'],
  ['the project differs', "UPDATE team_boards SET project = 'another'"],
  ['the group differs', "UPDATE team_boards SET group_id = 'another'"],
  [
    'a reader is starting',
    "INSERT INTO thread_starts (id, origin_input, request, started_at) SELECT id, 'starting', '{}', 1 FROM threads LIMIT 1",
  ],
])('peer approval leaves the question open when %s', (_, statement) =>
  run(
    Effect.gen(function* () {
      const { source, store, approve, before, sql } = yield* pending

      yield* sql.unsafe(statement)

      expect(yield* approve(store)).toEqual([])
      expect(yield* store.read(source)).toEqual(before)
    }),
  ),
)
