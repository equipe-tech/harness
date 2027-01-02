import { expect, test } from 'bun:test'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { BoardSnapshot } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { Effect, Schema, Stream } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { pendingQuestion } from './board-consent.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, run, tagged } from './scenario.test-utils.ts'
import { privateReference } from './team-board.fixture.ts'
import {
  completed,
  conversation,
  names,
  requestServer,
  runsEnded,
  send,
} from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

const turn =
  (name: string, call: string, args: Schema.Json = {}): Turn =>
  () =>
    Stream.make(toolCall(name, call, args), responseEnded('ToolUse'))

const task = { _tag: 'Create', tasks: [{ title: 'Review', expected: 'Evidence', needs: [] }] }
const privateAnswer = 'Do not forward my final answer.'
const accepted = { _tag: 'Answered', answers: [{ choices: ['Use this group'] }] } as const

const decodeReceipt = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      revision: Schema.Natural,
      peers: Schema.Array(Schema.Struct({ thread: ThreadId, status: Schema.String })),
    }),
  ),
)

const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))

const team = Effect.fnUntraced(function* (
  room: Effect.Success<typeof deliveryRoom>,
  scenario: 'single' | 'full' | 'mixed' = 'single',
) {
  const { source, target, database, directory } = room

  const prior = { single: 0, full: 8, mixed: 7 }[scenario]

  const planner = [
    turn('open_team', 'propose', {}),
    turn('open_team', 'open', {}),
    ...(scenario === 'mixed' ? [send(target, false)] : []),
    ...Array.from({ length: prior }, (_, i) =>
      turn('invite_peers', 'prior' + i, { members: [target] }),
    ),
    turn('invite_peers', 'invite', { members: [target] }),
    reply('Invitation saved.'),
  ]

  const peer = [
    ...(scenario === 'single' ? [] : [() => Stream.never]),
    turn('board', 'read'),
    turn('plan_board', 'plan', { action: task }),
    turn('post_room', 'share', { text: 'I added a review task.' }),
    reply(privateAnswer),
  ]

  const provider = conversation(
    new Map([
      [source, planner],
      [target, peer],
    ]),
  )

  const server = yield* requestServer(
    database,
    directory,
    provider,
    undefined,
    undefined,
    undefined,
    { teamPlanning: true },
  )

  yield* server.execution.submit({
    id: source,
    inputId: InputId.make('ask'),
    text: 'Plan and invite a peer. ' + privateReference,
  })

  yield* pollUntil(
    server.store.read(source),
    (events) => tagged(events, 'QuestionAsked').length === 1 && !server.execution.agentBusy(source),
  )

  const pending = yield* pendingQuestion(room, { ...server, provider })

  yield* server.execution.submit({
    id: source,
    inputId: InputId.make('consent'),
    text: replyText(pending.questions, accepted),
    answer: { toolCallId: pending.toolCallId, reply: accepted },
  })

  yield* runsEnded(server, source, 1)

  return { ...room, server, provider }
})

test('an authorized peer plans from its first request and only its deliberate Room post is shared', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom

      yield* Effect.gen(function* () {
        const { server, source, target, provider, sql } = yield* team(room)
        const planner = provider.requests.filter((request) => request.threadId === source)
        const last = yield* Effect.fromNullishOr(planner.at(-1))

        expect(decodeReceipt(completed(last, 'invite'))).toEqual({
          revision: 2,
          peers: [{ thread: target, status: 'saved' }],
        })

        const peer = yield* runsEnded(server, target, 1)

        const events = yield* pollUntil(
          server.store.read(source),
          (history) => tagged(history, 'ThreadRequestClosed').length > 0,
        )

        const intent = yield* Effect.fromNullishOr(tagged(events, 'ThreadRequested')[0])
        const requests = provider.requests.filter((request) => request.threadId === target)
        const first = yield* Effect.fromNullishOr(requests[0])
        const board = snapshot(completed(yield* Effect.fromNullishOr(requests[1]), 'read'))

        expect(names(first)).toContain('board')
        expect(names(first)).toContain('plan_board')
        expect(names(first)).not.toContain('invite_peers')
        expect(names(first)).not.toContain('message_thread')
        expect(board).toMatchObject({ origin: source, revision: 2, tasks: [] })

        expect(tagged(events, 'ThreadRequested')).toMatchObject([
          { invitation: board.objective, target, notify: false },
        ])

        expect(tagged(events, 'ThreadRequestClosed')).toMatchObject([
          { request: intent.request, status: 'completed', targetRun: first.runId },
        ])

        expect(tagged(events, 'InputQueued')).toHaveLength(1)

        expect(tagged(peer, 'InputQueued')).toMatchObject([
          {
            inputId: intent.request,
            origin: {
              kind: 'Request',
              request: intent.request,
              thread: source,
              invitation: board.objective,
            },
          },
        ])

        expect(tagged(peer, 'InputAccepted')).toEqual([
          expect.objectContaining({ inputId: intent.request, runId: first.runId }),
        ])

        expect(JSON.stringify(requests)).not.toContain(privateReference)
        expect(JSON.stringify(peer)).toContain(privateAnswer)
        expect(JSON.stringify(events)).not.toContain(privateAnswer)

        expect(yield* sql`SELECT json_extract(body,'$.title') FROM board_tasks`.values).toEqual([
          ['Review'],
        ])

        expect(yield* sql`SELECT text FROM room_posts`.values).toEqual([['I added a review task.']])
      }).pipe(Effect.provide(residentDatabaseWorkers(room.database)))
    }),
  ))

test('an exhausted invitation budget reports the limit instead of a permission error', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { server, source } = yield* team(room, 'full')
      const events = yield* server.store.read(source)

      expect(tagged(events, 'ThreadRequested')).toHaveLength(8)

      expect(tagged(events, 'ToolCallFinished').at(-1)).toMatchObject({
        toolCallId: 'invite',
        outcome: {
          _tag: 'Failed',
          message: expect.stringContaining('The limit of this run or Board was reached.'),
        },
      })
    }),
  ))

test('an ordinary request leaves room for only seven invitations from the same sender', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { server, source, target, sql } = yield* team(room, 'mixed')
      const events = yield* server.store.read(source)
      const requests = tagged(events, 'ThreadRequested')

      expect(requests.filter((intent) => !intent.invitation)).toEqual([
        expect.objectContaining({ toolCallId: 'send', target, notify: false }),
      ])

      expect(requests.filter((intent) => intent.invitation)).toHaveLength(7)
      expect(tagged(events, 'ThreadRequestClosed')).toHaveLength(0)

      expect(tagged(events, 'ToolCallFinished').at(-1)).toMatchObject({
        toolCallId: 'invite',
        outcome: { _tag: 'Failed' },
      })

      expect(yield* sql`SELECT revision FROM board_objectives`.values).toEqual([[8]])
    }),
  ))
