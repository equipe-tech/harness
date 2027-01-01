import { expect, test } from 'bun:test'

import { savePost, turnOffRoom } from '@harness/agent-loop/room-posts'
import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import { BoardReceipt, BoardSnapshot } from '@harness/contracts/board'
import { InputId, RunId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { QuestionReply } from '@harness/contracts/question'
import { RoomPostId } from '@harness/contracts/room'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Schema, Stream } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, reply, resultOf, run, tagged } from './scenario.test-utils.ts'
import { goal, privateReference, planningServer } from './team-board.fixture.ts'
import { completed, names, runsEnded } from './thread-requests.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'

type Group = Effect.Success<typeof deliveryRoom>

type Waiting = Extract<ThreadEvent, { _tag: 'QuestionAsked' }>

const approved = {
  _tag: 'Answered',
  answers: [{ choices: ['Use this group'] }],
} satisfies QuestionReply

const planInput = InputId.make('request')

const proposal: Turn = () =>
  Stream.make(toolCall('open_team', 'invite', goal), responseEnded('ToolUse'))

const repeat: Turn = () =>
  Stream.make(toolCall('open_team', 'confirm', goal), responseEnded('ToolUse'))

const ask = Effect.fnUntraced(function* (
  server: Effect.Success<ReturnType<typeof planningServer>>,
  id: Group['source'],
) {
  yield* server.execution.submit({
    id,
    inputId: planInput,
    text: `Plan the import repair for ${privateReference}.`,
  })

  const waiting = yield* pollUntil(
    server.store.read(id),
    (history) =>
      history.some(({ _tag }) => _tag === 'QuestionAsked' || _tag === 'RunEnded') &&
      !server.execution.agentBusy(id),
  )

  return yield* Effect.fromNullishOr(tagged(waiting, 'QuestionAsked').at(-1))
})

const answer = (id: Group['source'], question: Waiting, decision: QuestionReply) => ({
  id,
  inputId: InputId.make('decision'),
  answer: { reply: decision, toolCallId: question.toolCallId },
  text: replyText(question.questions, decision),
})

const post = ({ sql, target }: Group, text: string) =>
  savePost(sql, { threadId: target, runId: RunId.make('post'), post: RoomPostId.make(text), text })

const grouped = Effect.gen(function* () {
  const room = yield* deliveryRoom

  yield* post(room, 'Earlier')

  return room
})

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

      const pending = yield* planningServer(room, [proposal]).pipe(
        Effect.flatMap((server) => ask(server, source)),
        Effect.provide(residentDatabaseWorkers(database)),
        Effect.scoped,
      )

      expect(pending.team).toMatchObject({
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

      expect(JSON.stringify(pending)).not.toContain(privateReference)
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
        expect(tagged(history, 'QuestionAsked')).toEqual([pending])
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
      const question = yield* ask(server, source)
      const history = yield* server.store.read(source)

      expect(question.team).toMatchObject(goal)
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
      const question = yield* ask(server, source)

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

      const question = yield* ask(server, source)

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

test('a late answer cannot approve a new run when the provider recycles a question ID', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql } = room
      const server = yield* planningServer(room, [proposal, proposal, repeat, reply('No change.')])
      const first = yield* ask(server, source)

      yield* server.execution.cancel(source, first.runId)

      yield* server.execution.submit({
        id: source,
        inputId: InputId.make('again'),
        text: 'Plan again.',
      })

      const history = yield* pollUntil(
        server.store.read(source),
        (events) =>
          tagged(events, 'QuestionAsked').length === 2 && !server.execution.agentBusy(source),
      )

      expect(tagged(history, 'QuestionAsked').at(-1)?.runId).not.toBe(first.runId)

      yield* server.execution.submit(answer(source, first, approved))

      yield* runsEnded(server, source, 1)

      expect(resultOf(server.provider.requestAt(3), 'confirm')?.outcome).toMatchObject({
        _tag: 'Failed',
      })

      expect(yield* sql`SELECT * FROM board_operations`).toEqual([])
    }),
  ))

test('a later post invalidates the exact proposal instead of approving the current room', () =>
  run(
    Effect.gen(function* () {
      const room = yield* grouped
      const { source, sql } = room
      const server = yield* planningServer(room, [proposal, repeat, reply('Ask again later.')])
      const question = yield* ask(server, source)

      yield* post(room, 'Later')

      yield* server.execution.submit(answer(source, question, approved))

      yield* runsEnded(server, source, 1)

      expect(yield* sql`SELECT id FROM board_objectives`).toEqual([])

      expect(resultOf(server.provider.requestAt(2), 'confirm')?.outcome).toMatchObject({
        _tag: 'Failed',
      })
    }),
  ))
