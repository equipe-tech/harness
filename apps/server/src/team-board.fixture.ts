import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { BoardAction, BoardInvite, BoardProposal, ObjectiveId } from '@harness/contracts/board'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Scope } from 'effect'

import { invitationText } from './board-dispatch.ts'
import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { appendEvents, startedInput } from './scenario.test-utils.ts'
import { makeTeamBoard } from './team-board.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'
import type { projectPair, Turn } from './thread-requests.fixture.ts'

export const privateReference = 'case-1975'
export const criteria = 'Build passes and change is reviewed'

const planActions = new Set<BoardAction['_tag']>(['Create', 'Edit', 'Cancel'])

type Change = { readonly action: BoardAction }

const memberBoard = (board: Effect.Success<ReturnType<typeof makeTeamBoard>>) => ({
  ...board,
  mutate: (identity: ToolCallIdentity, { action }: Change) =>
    Effect.flatMap(board.planning(identity, { action }, !planActions.has(action._tag)), (result) =>
      'tasks' in result ? Effect.die('Expected a receipt') : Effect.succeed(result),
    ),
  invitePeer: (identity: ToolCallIdentity, command: BoardInvite, capacity: boolean) =>
    Effect.flatMap(board.invite(identity, command, capacity), (result) => {
      if (result._tag !== 'Saved') {
        return Effect.die('Expected a saved invitation')
      }

      const [{ intent, closed }] = result.dispatches

      return Effect.succeed({
        reservation: { ...result.receipt, inputId: intent.request },
        intent,
        closed,
      })
    }),
  read: (identity: ToolCallIdentity, _objective?: ObjectiveId) =>
    Effect.flatMap(board.planning(identity), (result) =>
      'tasks' in result ? Effect.succeed(result) : Effect.die('Expected a Board'),
    ),
})

const inputId = InputId.make('team-request')
const planner = RunId.make('planning')
const reviewer = RunId.make('reviewing')

const calls =
  (threadId: ThreadId, runId: RunId) =>
  (name: string): ToolCallIdentity => ({ threadId, runId, toolCallId: ToolCallId.make(name) })

export const startBoard = Effect.fnUntraced(function* ({
  database,
  source,
  target,
}: Effect.Success<typeof projectPair>) {
  const authority = yield* makeThreadAuthority
  const reopen = () => Effect.map(makeTeamBoard(database, authority), memberBoard)
  const board = yield* reopen()
  const plan = calls(source, planner)
  const review = calls(target, reviewer)

  const message = `Fix the import for ${privateReference} and have a peer review it.`

  yield* appendEvents(database, source, startedInput(inputId, planner, message))

  const live =
    (thread: ThreadId) =>
    <A, E, R>(work: Effect.Effect<A, E, R>) =>
      authority.withOwnership(thread, (owner) => owner.trackRun(work))

  const asSource = live(source)

  return { board, reopen, plan, review, asSource, asTarget: live(target), authority, inputId }
})

export const approveProposal = Effect.fnUntraced(function* (
  { store }: Pick<Effect.Success<typeof directedBoard>, 'store'>,
  { threadId, runId, toolCallId }: ToolCallIdentity,
  asked: { readonly question: Question; readonly proposal: BoardProposal },
  choice: string,
) {
  const questions = [asked.question]
  const reply = { _tag: 'Answered', answers: [{ choices: [choice] }] } as const

  const question = yield* store.append(threadId, {
    _tag: 'QuestionAsked',
    runId,
    toolCallId,
    questions,
    team: asked.proposal,
  })

  yield* store.append(threadId, {
    _tag: 'QuestionAnswered',
    runId,
    toolCallId,
    inputId: InputId.make('approval-' + toolCallId),
    teamQuestionSequence: question.sequence,
    text: replyText(questions, reply),
    reply,
  })
})

export const approveTeam = Effect.fnUntraced(function* (
  { board, store }: Pick<Effect.Success<typeof directedBoard>, 'board' | 'store'>,
  identity: ToolCallIdentity,
) {
  const asked = yield* board.openTeam(identity, {})

  if (asked._tag !== 'Confirm') {
    return yield* Effect.die('Expected a question')
  }

  yield* approveProposal({ store }, identity, asked, 'Use this group')

  const opened = yield* board.openTeam(identity, {})

  return opened._tag === 'Opened' ? opened.receipt : yield* Effect.die('Expected a Board')
})

export const directedBoard = Effect.gen(function* () {
  const room = yield* deliveryRoom

  return { ...room, ...(yield* startBoard(room)) }
})

export const approvedBoard = Effect.gen(function* () {
  const team = yield* directedBoard
  const opened = yield* team.asSource(approveTeam(team, team.plan('open')))

  return { ...team, opened }
})

export const reservedBoard = Effect.gen(function* () {
  const fixture = yield* approvedBoard
  const { board, target, plan, asSource, store, source, opened } = fixture
  const invite: BoardInvite = { members: [target] }
  const { reservation } = yield* asSource(board.invitePeer(plan('invite'), invite, true))

  const accept = (
    id = reservation.inputId,
    invitation: ObjectiveId | undefined = opened.objective,
  ) =>
    store.appendBatch(target, [
      {
        _tag: 'InputQueued',
        inputId: id,
        text: invitationText,
        delivery: 'FollowUp',
        mentions: [],
        attachments: [],
        origin: { kind: 'Request', request: id, thread: source, ...(invitation && { invitation }) },
      },
      { _tag: 'InputAccepted', inputId: id, runId: reviewer },
    ])

  return { ...fixture, invite, reservation, accept }
})

export const withTeam = <E>(
  scenario: (team: Effect.Success<typeof reservedBoard>) => Effect.Effect<void, E, Scope.Scope>,
) =>
  timed(
    Effect.gen(function* () {
      const team = yield* reservedBoard

      yield* team.accept()

      yield* scenario(team).pipe(team.asSource, team.asTarget)
    }),
  )

export const teamServer = (
  { database, directory }: { readonly database: string; readonly directory: string },
  provider: ReturnType<typeof conversation>,
  teamPlanning = true,
) => requestServer(database, directory, provider, undefined, undefined, undefined, { teamPlanning })

export const planningServer = Effect.fnUntraced(function* (
  fixture: { readonly database: string; readonly directory: string } & (
    | { readonly source: ThreadId }
    | { readonly id: ThreadId }
  ),
  turns: ReadonlyArray<Turn>,
  teamPlanning: boolean = true,
) {
  const id = 'source' in fixture ? fixture.source : fixture.id
  const provider = conversation(new Map([[id, turns]]))

  return { ...(yield* teamServer(fixture, provider, teamPlanning)), provider }
})
