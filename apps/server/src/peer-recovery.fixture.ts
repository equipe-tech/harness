import { join } from 'node:path'

import { residentDatabaseWorkers } from '@harness/agent-loop/thread-database'
import type { BoardExpansion, BoardStart } from '@harness/contracts/board'
import { InputId, ThreadId } from '@harness/contracts/ids'
import { replyText } from '@harness/contracts/question'
import type { CreateThread } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'

import { opened } from './board-dispatch.fixture.ts'
import { peerAdmission } from './peer-admission.ts'
import { pollUntil, reply, tagged } from './scenario.test-utils.ts'
import { ended } from './thread-requests.events.fixture.ts'
import { conversation, requestServer } from './thread-requests.fixture.ts'

const title = 'Analyst'
const task = 'Claim the import task on the Board.'
const decision = { _tag: 'Answered', answers: [{ choices: ['Start these peers'] }] } as const

export const approvedStart = Effect.fnUntraced(function* (
  fresh: boolean = false,
  remote: boolean = false,
) {
  const room = yield* opened
  const { board, source, store, project, group, objective, asSource, plan } = room
  const target = ThreadId.make('analyst')
  const base = remote ? 'origin/main' : 'main'

  const command: BoardStart = {
    revision: 1,
    peers: [
      {
        title,
        task,
        ...(fresh ? { checkout: 'new', base, branch: 'investigate' } : { checkout: 'current' }),
      },
    ],
  }

  const request = InputId.make('invitation:place-analyst')

  const create: CreateThread = {
    inputId: request,
    project,
    group,
    text: task,
    checkout: fresh
      ? {
          _tag: 'NewWorktree',
          base,
          name: 'investigate',
          ...(remote && { fromRemote: true, source: { remote: 'origin', branch: 'main' } }),
        }
      : { _tag: 'Current' },
    model: 'stub',
    thinking: 'low',
    speed: 'standard',
  }

  const expansion: BoardExpansion = { objective, command, placements: [{ target, title, create }] }
  const proposed = plan('propose')
  const { runId, toolCallId } = proposed
  const result = yield* asSource(board.startPeers(proposed, command, true, expansion))

  if (result._tag !== 'Confirm') {
    return yield* Effect.die('Missing expansion question')
  }

  const questions = [result.question]

  const question = yield* store.append(source, {
    _tag: 'QuestionAsked',
    runId,
    toolCallId,
    questions,
    team: result.proposal,
  })

  yield* store.append(source, {
    _tag: 'QuestionAnswered',
    runId,
    toolCallId,
    inputId: InputId.make('decision'),
    text: replyText(questions, decision),
    reply: decision,
    teamQuestionSequence: question.sequence,
  })

  const confirm = (capacity = true) =>
    asSource(board.startPeers(plan('reserve'), command, capacity))

  return { ...room, peer: target, request, create, confirm, command, runId }
})

export const saveStart = Effect.fnUntraced(function* (
  team: Effect.Success<ReturnType<typeof approvedStart>>,
) {
  const { confirm, source, store, runId } = team

  const result = yield* confirm()

  if (result._tag !== 'Saved') {
    return yield* Effect.die('Missing saved approval')
  }

  const { intent } = result.dispatches[0]

  yield* store.append(source, ended(runId))

  const admission = peerAdmission({ source, intent })

  return { ...team, intent, admission }
})

export const reserveStart = (fresh = false) => Effect.flatMap(approvedStart(fresh), saveStart)

type Reservation = Effect.Success<ReturnType<typeof saveStart>>

const serverFor = Effect.fnUntraced(function* ({ database, directory, peer }: Reservation) {
  const provider = conversation(new Map([[peer, [reply('My private notes')]]]))

  const server = yield* requestServer(
    database,
    directory,
    provider,
    () => join(directory, 'checkouts'),
    undefined,
    undefined,
    { teamPlanning: true },
  )

  return { ...server, provider }
})

export const recoveredStart = Effect.fnUntraced(
  function* (team: Reservation) {
    const { source, peer } = team
    const { store, execution, provider } = yield* serverFor(team)

    const origin = yield* pollUntil(
      store.read(source),
      (events) => tagged(events, 'ThreadRequestClosed').length > 0 && !execution.agentBusy(peer),
    )

    return { origin, peer: yield* store.read(peer), provider }
  },
  (work, { database }) =>
    work.pipe(Effect.provide(residentDatabaseWorkers(database)), Effect.scoped),
)
