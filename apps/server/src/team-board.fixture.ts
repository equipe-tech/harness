import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import type { BoardAction, ObjectiveId } from '@harness/contracts/board'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Scope } from 'effect'

import { invitationText } from './board-dispatch.ts'
import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { appendEvents, startedInput } from './scenario.test-utils.ts'
import { makeTeamBoard } from './team-board.ts'
import type { NameSuggestion } from './thread-naming.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'
import type { projectPair, Turn } from './thread-requests.fixture.ts'

export const privateReference = 'case-1975'
export const criteria = 'Build passes and change is reviewed'

const planActions = new Set<BoardAction['_tag']>(['Create', 'Edit', 'Cancel'])

type Change = {
  readonly objective?: ObjectiveId
  readonly revision: number
  readonly action: BoardAction
}

const memberBoard = (board: Effect.Success<ReturnType<typeof makeTeamBoard>>) => ({
  ...board,
  mutate: (identity: ToolCallIdentity, { revision, action }: Change) =>
    Effect.flatMap(
      board.planning(identity, { revision, action }, !planActions.has(action._tag)),
      (result) => ('tasks' in result ? Effect.die('Expected a receipt') : Effect.succeed(result)),
    ),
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

export const approveTeam = Effect.fnUntraced(function* (
  { board, store }: Pick<Effect.Success<typeof directedBoard>, 'board' | 'store'>,
  identity: ToolCallIdentity,
) {
  const { threadId, runId, toolCallId } = identity
  const asked = yield* board.openTeam(identity, {})

  if (asked._tag !== 'Confirm') {
    return yield* Effect.die('Expected a question')
  }

  const questions = [asked.question]
  const reply = { _tag: 'Answered', answers: [{ choices: ['Use this group'] }] } as const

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
    inputId: InputId.make('approval'),
    teamQuestionSequence: question.sequence,
    text: replyText(questions, reply),
    reply,
  })

  const opened = yield* board.openTeam(identity, {})

  return opened._tag === 'Opened' ? opened.receipt : yield* Effect.die('Expected a Board')
})

export const directedBoard = Effect.gen(function* () {
  const room = yield* deliveryRoom

  return { ...room, ...(yield* startBoard(room)) }
})

export const reservedBoard = Effect.gen(function* () {
  const fixture = yield* directedBoard
  const { board, target, plan, asSource, store, source } = fixture
  const opened = yield* asSource(approveTeam(fixture, plan('open')))
  const invite = { revision: opened.revision, member: target }
  const { receipt } = yield* asSource(board.invitePeer(plan('invite'), invite, true))

  const accept = (id = receipt.inputId, invitation: ObjectiveId | undefined = opened.objective) =>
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

  return { ...fixture, opened, invite, reservation: receipt, accept }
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

export const planningServer = Effect.fnUntraced(function* (
  fixture: { readonly database: string; readonly directory: string } & (
    | { readonly source: ThreadId }
    | { readonly id: ThreadId }
  ),
  turns: ReadonlyArray<Turn>,
  teamPlanning: boolean = true,
  suggest?: NameSuggestion,
) {
  const { database, directory } = fixture
  const id = 'source' in fixture ? fixture.source : fixture.id
  const provider = conversation(new Map([[id, turns]]))

  const server = yield* requestServer(
    database,
    directory,
    provider,
    undefined,
    undefined,
    suggest,
    { teamPlanning },
  )

  return { ...server, provider }
})
