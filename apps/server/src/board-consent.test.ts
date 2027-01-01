import { expect, test } from 'bun:test'

import { turnOffRoom } from '@harness/agent-loop/room-posts'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId, ToolCallId } from '@harness/contracts/ids'
import type { QuestionReply } from '@harness/contracts/question'
import { Effect, Schema, Stream } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import {
  answer,
  approved,
  ask,
  grouped,
  incompleteProposal,
  peerProposal,
  pendingQuestion,
  planInput,
  post,
  proposal,
  rejected,
  repeat,
  replacement,
} from './board-consent.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, resultOf, run, tagged } from './scenario.test-utils.ts'
import { goal, privateReference, planningServer } from './team-board.fixture.ts'
import { completed, names, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

test('the agent tells the user when the existing group needs its Room enabled', () =>
  run(
    Effect.gen(function* () {
      const fixture = yield* deliveryRoom
      const { source, sql, project, group, room } = fixture

      yield* turnOffRoom(sql, { project, group, room }, 0)

      const server = yield* planningServer(fixture, [proposal, reply('Room off.')])

      yield* server.execution.submit({ id: source, inputId: planInput, text: 'Plan it.' })

      const history = yield* runsEnded(server, source, 1)

      expect(tagged(history, 'QuestionAsked')).toEqual([])
      expect(yield* sql`SELECT id FROM rooms`).toEqual([])

      expect(resultOf(server.provider.requestAt(1), 'invite')?.outcome).toMatchObject({
        _tag: 'Failed',
        message: expect.stringContaining('Only the user can turn it on.'),
      })
    }),
  ))

test('the saved audience and the original input survive a restart before the user decides', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, target, sql, database, group } = room

      const { saved, pending } = yield* planningServer(room, [proposal]).pipe(
        Effect.flatMap((server) => ask(server, room)),
        Effect.provide(residentDatabaseWorkers(database)),
        Effect.scoped,
      )

      expect(saved.team).toMatchObject({
        inputId: planInput,
        ...goal,
        audience: {
          group,
          room: room.room,
          members: [source, target].sort(),
          sequence: 1,
          revision: 0,
        },
      })

      expect(JSON.stringify(saved)).not.toContain(privateReference)
      expect(yield* sql`SELECT id FROM board_objectives`).toEqual([])

      const resume = Effect.gen(function* () {
        const server = yield* planningServer(room, [
          repeat,
          () => Stream.make(toolCall('board'), responseEnded('ToolUse')),
          reply('Ready.'),
        ])

        const request = answer(source, pending, approved)

        yield* server.execution.submit(request)

        const history = yield* runsEnded(server, source, 1)

        expect(yield* server.execution.submit(request)).toBe(request.inputId)
        expect(tagged(history, 'QuestionAsked')).toEqual([saved])
        expect(tagged(history, 'QuestionAnswered')).toMatchObject([{ reply: approved }])
        expect(tagged(history, 'InputAccepted')).toMatchObject([{ inputId: planInput }])

        const last = server.provider.requestAt(2)

        const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))(
          completed(last, 'confirm'),
        )

        const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))(
          completed(last, 'board'),
        )

        expect(snapshot).toEqual({
          ...goal,
          ...receipt,
          origin: source,
          review: { reviewer: source, generation: 1, status: 'Working' },
          tasks: [],
          ready: [],
          paused: false,
        })

        expect(names(last)).toContain('plan_board')
        expect(yield* server.store.read(target)).toEqual([])
      })

      yield* resume.pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped)

      expect(yield* sql`SELECT origin, input_id, revision FROM board_objectives`.values).toEqual([
        [source, planInput, 1],
      ])

      expect(yield* sql`SELECT count(*) FROM board_operations`.values).toEqual([[1]])
    }),
  ))

const fake: Turn = () =>
  Stream.make(
    toolCall('ask', 'imitate', {
      questions: [
        {
          question: 'Use this group?',
          options: [{ label: 'Use this group' }, { label: 'Keep it unchanged' }],
        },
      ],
    }),
    responseEnded('ToolUse'),
  )

const denials = [
  {
    reason: 'the user declines',
    first: proposal,
    reply: { _tag: 'Answered', answers: [{ choices: ['Keep it unchanged'] }] },
  },
  { reason: 'the user dismisses', first: proposal, reply: { _tag: 'Dismissed' } },
  {
    reason: 'free text copies the option',
    first: proposal,
    reply: { _tag: 'Answered', answers: [{ choices: [], text: 'Use this group' }] },
  },
  { reason: 'the agent imitates the question', first: fake, reply: approved },
] satisfies ReadonlyArray<{ reason: string; first: Turn; reply: QuestionReply }>

test('a grouped proposal stops later sibling tools before they can post, send or delegate', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql, target } = room

      const combined: Turn = () =>
        Stream.make(
          toolCall('open_team', 'propose', goal),
          toolCall('post_room', 'share', { text: 'Start reproducing.' }),
          toolCall('message_thread', 'send', { thread: target, text: 'Go.' }),
          toolCall('delegate', 'delegate', { task: 'Reproduce' }),
          responseEnded('ToolUse'),
        )

      const server = yield* planningServer(room, [combined, reply('No change.')])
      const { saved } = yield* ask(server, room)
      const history = yield* server.store.read(source)

      expect(saved.team).toMatchObject(goal)
      expect(yield* sql`SELECT text FROM room_posts`.values).toEqual([['Earlier']])
      expect(tagged(history, 'TaskDelegated')).toEqual([])
      expect(tagged(history, 'ThreadRequested')).toEqual([])

      expect(tagged(history, 'ToolCallFinished')).toMatchObject([
        { toolCallId: 'share', outcome: { _tag: 'Failed' } },
        { toolCallId: 'send', outcome: { _tag: 'Failed' } },
        { toolCallId: 'delegate', outcome: { _tag: 'Failed' } },
      ])
    }),
  ))

const retryAndPost: Turn = () =>
  Stream.make(
    toolCall('open_team', 'confirm', goal),
    toolCall('post_room', 'share', { text: 'Starting work.' }),
    responseEnded('ToolUse'),
  )

test.each(denials)('leaves the existing group unchanged when $reason', (decision) =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, project, sql, policy } = room

      const server = yield* planningServer(room, [
        decision.first,
        retryAndPost,
        reply('No change.'),
      ])

      const before = yield* policy.get(project)
      const posts = yield* sql`SELECT * FROM room_posts`
      const { pending: question } = yield* ask(server, room)

      yield* server.execution.submit(answer(source, question, decision.reply))

      const history = yield* runsEnded(server, source, 1)

      expect(resultOf(server.provider.requestAt(2), 'confirm')?.outcome).toMatchObject({
        _tag: 'Failed',
      })

      expect(tagged(history, 'QuestionAsked')).toHaveLength(1)
      expect(yield* sql`SELECT * FROM room_posts`).toEqual(posts)
      expect(yield* policy.get(project)).toEqual(before)
      expect(yield* sql`SELECT room FROM team_boards`).toEqual([])
      expect(yield* sql`SELECT id FROM board_operations`).toEqual([])
    }),
  ),
)

const replaceGoal =
  (field: string): Turn =>
  () =>
    Stream.make(
      toolCall('open_team', 'replace', { ...goal, [field]: 'Publish the artifact' }),
      responseEnded('ToolUse'),
    )

test.each(['goal', 'criteria'])('approval cannot be transferred to another %s', (field) =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql } = room

      const server = yield* planningServer(room, [
        proposal,
        replaceGoal(field),
        reply('No change.'),
      ])

      const { pending: question } = yield* ask(server, room)

      yield* server.execution.submit(answer(source, question, approved))

      const history = yield* runsEnded(server, source, 1)

      expect(tagged(history, 'QuestionAsked')).toHaveLength(1)

      expect(resultOf(server.provider.requestAt(2), 'replace')?.outcome).toMatchObject({
        _tag: 'Failed',
      })

      expect(yield* sql`SELECT * FROM board_operations`).toEqual([])
    }),
  ),
)

test('an ordinary question cannot take a team question ID supplied by the provider', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const { source } = room
      const { pending } = yield* peerProposal(room)

      const ordinary: Turn = () =>
        Stream.make(
          toolCall('ask', pending.toolCallId, { questions: [{ question: 'Which file?' }] }),
          responseEnded('ToolUse'),
        )

      const server = yield* planningServer(room, [ordinary, reply('Done.')])
      const { pending: current } = yield* ask(server, room)
      const dismissed = { _tag: 'Dismissed' } as const

      expect(current.team).toBeUndefined()
      expect(yield* rejected(server, answer(source, pending, dismissed))).toBe('InvalidInput')

      const request = answer(source, current, dismissed)

      yield* server.execution.submit(request)

      const history = yield* runsEnded(server, source, 1)

      expect(tagged(history, 'QuestionAnswered')).toMatchObject([
        { toolCallId: pending.toolCallId, reply: dismissed },
      ])

      expect(yield* server.execution.submit(request)).toBe(request.inputId)
    }),
  ))

test('a matching question sequence in another thread cannot authorize this proposal', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom
      const first = yield* peerProposal(room)
      const server = yield* planningServer(room, [proposal])
      const current = yield* ask(server, room)
      const request = answer(room.source, first.pending, approved)

      expect(first.saved.sequence).toBe(current.saved.sequence)
      expect(request.text).toBe(answer(room.source, current.pending, approved).text)

      expect(yield* rejected(server, request)).toBe('InvalidInput')

      expect(yield* pendingQuestion(room, server)).toEqual(current.pending)
    }),
  ))

test('a saved team proposal without its preview cannot accept an approval', () =>
  run(
    Effect.gen(function* () {
      const room = yield* deliveryRoom

      yield* incompleteProposal(room)

      const server = yield* planningServer(room, [])
      const current = yield* pendingQuestion(room, server)
      const request = answer(room.source, current, approved)

      expect(yield* rejected(server, request)).toBe('Unavailable')

      expect(current.team).toBe('DismissOnly')
      expect(tagged(yield* server.store.read(room.source), 'QuestionAnswered')).toEqual([])
    }),
  ))

test('a stale or unstructured reply cannot close the replacement team question after restart', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, database } = room

      const { first, current } = yield* replacement(room).pipe(
        Effect.provide(residentDatabaseWorkers(database)),
        Effect.scoped,
      )

      const server = yield* planningServer(room, [])
      const raw = { ...current, toolCallId: ToolCallId.make('invite') }
      const plain = { id: source, inputId: InputId.make('plain'), text: 'Use this group' }
      const dismiss = answer(source, first, { _tag: 'Dismissed' })

      expect(yield* rejected(server, answer(source, raw, approved))).toBe('InvalidInput')
      expect(yield* rejected(server, answer(source, first, approved))).toBe('InvalidInput')
      expect(yield* rejected(server, dismiss)).toBe('InvalidInput')
      expect(yield* rejected(server, plain)).toBe('InvalidInput')
      expect(yield* pendingQuestion(room, server)).toEqual(current)
      expect(tagged(yield* server.store.read(source), 'QuestionAnswered')).toEqual([])
      expect(server.provider.requests).toEqual([])
    }),
  ))

test('fresh consent opens the Board after a cancelled proposal reused the same call ID', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, database } = room

      const { first, current } = yield* replacement(room).pipe(
        Effect.provide(residentDatabaseWorkers(database)),
        Effect.scoped,
      )

      const server = yield* planningServer(room, [
        repeat,
        () => Stream.make(toolCall('board'), responseEnded('ToolUse')),
        reply('Ready.'),
      ])

      const request = answer(source, current, approved)

      yield* server.execution.submit(request)

      const history = yield* runsEnded(server, source, 1)
      const last = server.provider.requestAt(2)

      const receipt = Schema.decodeUnknownSync(Schema.fromJsonString(BoardReceipt))(
        completed(last, 'confirm'),
      )

      expect(receipt.revision).toBe(1)

      const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(BoardSnapshot))(
        completed(last, 'board'),
      )

      expect(snapshot).toMatchObject({ ...goal, objective: receipt.objective, origin: source })

      expect(tagged(history, 'QuestionAnswered')).toMatchObject([
        { runId: current.runId, toolCallId: 'invite', reply: approved },
      ])

      expect(yield* server.execution.submit(request)).toBe(request.inputId)

      expect(yield* rejected(server, answer(source, first, approved))).toBe('InvalidInput')
    }),
  ))

test('disabling planning refuses approval and allows explicit dismissal without resuming the run', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, database, sql } = room

      const { pending } = yield* planningServer(room, [proposal]).pipe(
        Effect.flatMap((server) => ask(server, room)),
        Effect.provide(residentDatabaseWorkers(database)),
        Effect.scoped,
      )

      const server = yield* planningServer(room, [], false)
      const { submit } = server.execution

      expect(yield* rejected(server, answer(source, pending, approved))).toBe('Unavailable')

      const current = yield* pendingQuestion(room, server)

      expect(pending.team).toBe('Confirm')
      expect(current).toEqual({ ...pending, team: 'DismissOnly' })
      expect(tagged(yield* server.store.read(source), 'QuestionAnswered')).toEqual([])

      const dismissal = answer(source, current, { _tag: 'Dismissed' })
      const before = yield* server.store.read(source)

      yield* sql`
        CREATE TRIGGER reject_dismissal BEFORE INSERT ON thread_events
        WHEN json_extract(NEW.payload, '$._tag') = 'RunCancelled'
        BEGIN SELECT RAISE(ABORT, 'rejected'); END
      `

      expect(yield* rejected(server, dismissal)).toBe('Unavailable')
      expect(yield* server.store.read(source)).toEqual(before)
      expect(yield* pendingQuestion(room, server)).toEqual(current)

      yield* sql`DROP TRIGGER reject_dismissal`

      yield* submit(dismissal)

      const history = yield* pollUntil(
        server.store.read(source),
        () => !server.execution.agentBusy(source),
      )

      expect(tagged(history, 'QuestionAnswered')).toMatchObject([{ reply: { _tag: 'Dismissed' } }])
      expect(tagged(history, 'RunCancelled')).toMatchObject([{ runId: current.runId }])

      expect(tagged(history, 'ToolCallFinished')).toMatchObject([
        { toolCallId: 'invite', outcome: { _tag: 'Cancelled' } },
      ])

      expect(yield* submit(dismissal)).toBe(dismissal.inputId)
      expect(yield* server.store.read(source)).toEqual(history)
      expect(server.provider.requests).toEqual([])
      expect(yield* sql`SELECT room FROM team_boards`).toEqual([])
    }),
  ))

test('a later post invalidates the exact proposal instead of approving the current room', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql } = room
      const server = yield* planningServer(room, [proposal, repeat, reply('Ask again later.')])
      const { pending: question } = yield* ask(server, room)

      yield* post(room, 'Later')

      yield* server.execution.submit(answer(source, question, approved))

      yield* runsEnded(server, source, 1)

      expect(yield* sql`SELECT id FROM board_objectives`).toEqual([])

      expect(resultOf(server.provider.requestAt(2), 'confirm')?.outcome).toMatchObject({
        _tag: 'Failed',
      })
    }),
  ))
