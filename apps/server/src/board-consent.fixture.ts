import { expect } from 'bun:test'

import { savePost } from '@harness/agent-loop/room-posts'
import { InputId, RunId } from '@harness/contracts/ids'
import { replyText, withoutPreviews } from '@harness/contracts/question'
import type { QuestionReply } from '@harness/contracts/question'
import { RoomPostId } from '@harness/contracts/room'
import type { PendingQuestion, SubmitThreadInput } from '@harness/contracts/workspace-rpc'
import { Effect, Stream } from 'effect'

import { responseEnded, toolCall } from '../../../packages/agent-loop/src/agent-loop.fixture.ts'
import { deliveryRoom } from './room-delivery.fixture.ts'
import { pollUntil, startedInput, tagged } from './scenario.test-utils.ts'
import { privateReference, planningServer } from './team-board.fixture.ts'
import type { Turn } from './thread-requests.fixture.ts'
import { localWorkspace, WorkspaceReader } from './workspace.ts'

type Group = Effect.Success<typeof deliveryRoom>

type Server = Effect.Success<ReturnType<typeof planningServer>>

export const approved = {
  _tag: 'Answered',
  answers: [{ choices: ['Use this group'] }],
} satisfies QuestionReply

export const planInput = InputId.make('request')

export const proposal: Turn = () =>
  Stream.make(toolCall('open_team', 'invite', {}), responseEnded('ToolUse'))

export const repeat: Turn = () =>
  Stream.make(toolCall('open_team', 'confirm', {}), responseEnded('ToolUse'))

export const pendingQuestion = (
  { database, source: id }: Pick<Group, 'database' | 'source'>,
  server: Server,
) =>
  Effect.gen(function* () {
    const reader = yield* WorkspaceReader
    const detail = yield* reader.GetThread({ id })
    const session = yield* reader.GetThreadSession({ id })

    expect(session.pendingQuestion).toEqual(detail.pendingQuestion)

    return yield* Effect.fromNullishOr(detail.pendingQuestion)
  }).pipe(
    Effect.provide(
      localWorkspace(
        database,
        server.authority,
        undefined,
        undefined,
        server.coordination.openTeam !== undefined,
      ),
    ),
  )

export const ask = Effect.fnUntraced(function* (server: Server, room: Group) {
  const id = room.source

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

  const saved = yield* Effect.fromNullishOr(tagged(waiting, 'QuestionAsked').at(-1))

  return { saved, pending: yield* pendingQuestion(room, server) }
})

export const askedAgain = (server: Server, id: Group['source']) =>
  pollUntil(
    server.store.read(id),
    (events) => tagged(events, 'QuestionAsked').length === 2 && !server.execution.agentBusy(id),
  )

export const answer = (
  id: Group['source'],
  question: PendingQuestion,
  decision: QuestionReply,
) => ({
  id,
  inputId: InputId.make('decision'),
  answer: { reply: decision, toolCallId: question.toolCallId },
  text: replyText(question.questions, decision),
})

export const post = ({ sql, target }: Group, text: string) =>
  savePost(sql, { threadId: target, runId: RunId.make('post'), post: RoomPostId.make(text), text })

export const grouped = Effect.gen(function* () {
  const room = yield* deliveryRoom

  yield* post(room, 'Earlier')

  return room
})

export const replacement = Effect.fnUntraced(function* (room: Group) {
  const { source } = room
  const server = yield* planningServer(room, [proposal, proposal])
  const { pending: first } = yield* ask(server, room)

  yield* server.execution.cancel(source, first.runId)

  yield* server.execution.submit({
    id: source,
    inputId: InputId.make('again'),
    text: 'Plan again.',
  })

  const history = yield* pollUntil(
    server.store.read(source),
    (events) => tagged(events, 'QuestionAsked').length === 2 && !server.execution.agentBusy(source),
  )

  const current = yield* pendingQuestion(room, server)

  expect(tagged(history, 'QuestionAsked')).toMatchObject([
    { toolCallId: 'invite' },
    { toolCallId: 'invite' },
  ])

  expect(current.runId).not.toBe(first.runId)
  expect(current.toolCallId).not.toBe(first.toolCallId)
  expect(replyText(current.questions, approved)).toBe(replyText(first.questions, approved))

  return { first, current }
})

export const peerProposal = (room: Group) => {
  const other = { ...room, source: room.target }

  return planningServer(other, [proposal]).pipe(
    Effect.flatMap((server) => ask(server, other)),
    Effect.scoped,
  )
}

export const rejected = (server: Server, request: SubmitThreadInput) =>
  server.execution.submit(request).pipe(
    Effect.flip,
    Effect.map(({ reason }) => reason),
  )

export const incompleteProposal = Effect.fnUntraced(function* (room: Group) {
  const { saved } = yield* peerProposal(room)
  const { runId, toolCallId, questions, team } = saved

  yield* room.store.appendBatch(room.source, [
    ...startedInput(planInput, runId),
    {
      _tag: 'QuestionAsked',
      runId,
      toolCallId,
      questions: withoutPreviews(questions),
      team: yield* Effect.fromNullishOr(team),
    },
  ])
})
