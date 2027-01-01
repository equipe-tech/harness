import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { InputId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadId } from '@harness/contracts/ids'
import { makeThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect } from 'effect'
import type { Scope } from 'effect'

import { deliveryRoom, timed } from './room-delivery.fixture.ts'
import { appendEvents, startedInput } from './scenario.test-utils.ts'
import { makeTeamBoard } from './team-board.ts'
import { fromPeer } from './thread-requests.events.fixture.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'
import type { projectPair, Turn } from './thread-requests.fixture.ts'

export const privateReference = 'case-1975'
export const goal = { goal: 'Repair the import', criteria: 'Build passes and change is reviewed' }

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
  const reopen = () => makeTeamBoard(database, authority)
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
  const audience = asSource(board.audience(plan('audience')))

  return { board, reopen, plan, review, asSource, asTarget: live(target), audience, inputId }
})

export const directedBoard = Effect.gen(function* () {
  const room = yield* deliveryRoom
  const session = yield* startBoard(room)
  const audience = yield* Effect.fromNullishOr(yield* session.audience)
  const direction = { threadId: room.source, inputId, audience }

  return { ...room, ...session, direction }
})

export const reservedBoard = Effect.gen(function* () {
  const fixture = yield* directedBoard
  const { board, direction, target, plan, asSource, store, source } = fixture
  const opened = yield* asSource(board.open(plan('open'), goal, direction))
  const invite = { objective: opened.objective, revision: opened.revision, member: target }
  const reservation = yield* asSource(board.invite(plan('invite'), invite))

  const accept = (id = reservation.inputId) =>
    store.appendBatch(target, fromPeer(id, reviewer, source))

  return { ...fixture, opened, invite, reservation, accept }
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
    undefined,
    { teamPlanning },
  )

  return { ...server, provider }
})
