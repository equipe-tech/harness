import { expect, test } from 'bun:test'

import { BoardReceipt } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { Deferred, Effect, Schema } from 'effect'

import { hold } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { answer, approved, ask, askedAgain, proposal, repeat } from './board-consent.fixture.ts'
import { turn } from './board-expansion.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, resultOf, run, tagged } from './scenario.test-utils.ts'
import { privateReference } from './team-board.fixture.ts'
import { completed, conversation, requestServer, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))
const readJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const create = { _tag: 'Create', tasks: [{ title: 'Repair', expected: 'Green build', needs: [] }] }
const claim = turn('work_board', 'claim', { action: { _tag: 'Claim' } })

const finish: Turn = (request) => {
  const { task, attempt } = receipt(completed(request, 'claim'))

  return turn('work_board', 'finish', {
    action: {
      _tag: 'Complete',
      task: task ?? '',
      attempt: attempt ?? '',
      result: 'Repaired',
      evidence: 'Build passed',
    },
  })(request)
}

const team = Effect.fnUntraced(function* (
  lead: ReadonlyArray<Turn>,
  member: ReadonlyArray<Turn>,
  existing?: Effect.Success<typeof deliveryRoom>,
) {
  const room = existing ?? (yield* deliveryRoom)

  const provider = conversation(
    new Map([
      [room.source, [proposal, repeat, turn('plan_board', 'create', { action: create }), ...lead]],
      [room.target, member],
    ]),
  )

  const server = {
    ...(yield* requestServer(
      room.database,
      room.directory,
      provider,
      undefined,
      undefined,
      undefined,
      { teamPlanning: true },
    )),
    provider,
  }

  const { pending } = yield* ask(server, room)

  yield* server.execution.submit(answer(room.source, pending, approved))

  const requestsOf = (id: ThreadId) => provider.requests.filter(({ threadId }) => threadId === id)

  const write = (inputId: string) =>
    server.execution.submit({
      id: room.target,
      inputId: InputId.make(inputId),
      text: `Take the next task for ${privateReference}.`,
    })

  return { ...room, server, requestsOf, write }
})

test.each(['dm', 'room:mention'])(
  'a member that nobody invited uses the Board when the user writes to it with %s',
  (inputId) =>
    run(
      Effect.gen(function* () {
        const { server, source, target, requestsOf, write } = yield* team(
          [reply('Planned.')],
          [claim, finish, reply('Done.')],
        )

        yield* runsEnded(server, source, 1)

        yield* write(inputId)

        yield* runsEnded(server, target, 1)

        const last = requestsOf(target).at(-1)

        expect(last && resultOf(last, 'finish')?.outcome).toMatchObject({ _tag: 'Completed' })
      }),
    ),
)

test('the words of the user never reach the Board, the Room or a question', () =>
  run(
    Effect.gen(function* () {
      const { server, source, target, write, sql, store } = yield* team(
        [reply('Planned.')],
        [claim, finish, reply(`Done for ${privateReference}.`)],
      )

      yield* runsEnded(server, source, 1)

      yield* write('dm')

      yield* runsEnded(server, target, 1)

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_schema WHERE type = 'table'
          AND (name GLOB 'board_*' OR name IN ('team_boards', 'room_posts'))
      `

      const shared = yield* Effect.forEach(tables, ({ name }) => sql`SELECT * FROM ${sql(name)}`)

      expect(JSON.stringify(shared)).toContain('Green build')
      expect(JSON.stringify(shared)).not.toContain(privateReference)

      const questions = tagged(yield* store.read(source), 'QuestionAsked')

      expect(questions).toHaveLength(1)
      expect(JSON.stringify(questions)).not.toContain(privateReference)
    }),
  ))

test.each([{}, { task: true }])(
  'an owner that ends its run with the task in hand wakes who waits for help, %j',
  ({ task }: { readonly task?: boolean }) =>
    run(
      Effect.gen(function* () {
        const listen: Turn = (request) =>
          turn('wait_board', 'listen', {
            until: 'Help',
            ...(task && { task: receipt(completed(request, 'create')).created?.[0] ?? '' }),
          })(request)

        const { server, source, target, requestsOf, write, store } = yield* team(
          [listen, turn('board', 'read', {}), reply('I see that it stopped.')],
          [claim, reply('I will get back to it.')],
        )

        yield* pollUntil(store.read(source), (history) =>
          tagged(history, 'ToolCallStarted').some(({ boardWait }) => boardWait),
        )

        yield* write('dm')

        yield* runsEnded(server, target, 1)

        yield* runsEnded(server, source, 1)

        const last = requestsOf(source).at(-1)

        const claimed = receipt(
          completed(requestsOf(target).at(-1) ?? server.provider.requestAt(0), 'claim'),
        )

        expect(last && readJson(completed(last, 'listen'))).toMatchObject({
          until: 'Help',
          cause: 'Stop',
          task: claimed.task,
        })

        expect(last && readJson(completed(last, 'read'))).toMatchObject({
          stopped: [claimed.task],
          tasks: [{ id: claimed.task, state: { _tag: 'Claimed', member: target } }],
        })
      }),
    ),
)

test('a colleague cannot wake a member that the user stopped, by invitation or by message', () =>
  run(
    Effect.gen(function* () {
      const working = yield* Deferred.make<void>()
      const room = yield* deliveryRoom
      const { source, target } = room

      const { server, write, store } = yield* team(
        [
          reply('Planned.'),
          turn('message_thread', 'send', { thread: target, text: 'Go on.' }),
          turn('invite_peers', 'reinvite', { members: [target] }),
        ],
        [() => hold(working)],
        room,
      )

      const { execution } = server

      yield* runsEnded(server, source, 1)

      yield* write('dm')

      yield* Deferred.await(working)

      yield* execution.stop(target)

      yield* execution.submit({
        id: source,
        inputId: InputId.make('again'),
        text: 'Ask for help.',
      })

      const events = yield* askedAgain(server, source)
      const last = yield* Effect.fromNullishOr(server.provider.requests.at(-1))

      expect(resultOf(last, 'send')?.outcome).toMatchObject({
        _tag: 'Failed',
        message: expect.stringContaining('The user stopped this member'),
      })

      expect(tagged(events, 'QuestionAsked').at(-1)?.team).toMatchObject({
        _tag: 'Resume',
        members: [{ member: target }],
      })

      expect(tagged(yield* store.read(target), 'InputQueued')).toHaveLength(1)
    }),
  ))

test('a request saved before the user stopped a member closes instead of waking it', () =>
  run(
    Effect.gen(function* () {
      const working = yield* Deferred.make<void>()
      const room = yield* deliveryRoom
      const { source, target } = room

      const { server, write, store } = yield* team(
        [
          reply('Planned.'),
          turn('message_thread', 'send', { thread: target, text: 'Go on.', notify: false }),
          reply('Sent.'),
        ],
        [() => hold(working)],
        room,
      )

      const { execution } = server

      yield* runsEnded(server, source, 1)

      yield* write('dm')

      yield* Deferred.await(working)

      yield* execution.submit({ id: source, inputId: InputId.make('ask'), text: 'Ask for help.' })

      yield* runsEnded(server, source, 2)

      yield* execution.stop(target)

      const sent = yield* pollUntil(
        store.read(source),
        (events) => tagged(events, 'ThreadRequestClosed').length > 0,
      )

      expect(tagged(sent, 'ThreadRequestClosed')).toMatchObject([{ status: 'cancelled' }])
      expect(tagged(yield* store.read(target), 'InputAccepted')).toHaveLength(1)
    }),
  ))
