import { BoardGoal, BoardMemberWork, BoardRecover, BoardStart } from '@harness/contracts/board'
import type { ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Deferred, Effect, Option, Result, Schema } from 'effect'

import { planningOrigin } from './run-authority.ts'
import type { Streaming } from './run-response.ts'
import {
  boardCalls,
  boardName,
  invitePeerName,
  isTeamProposal,
  openTeamName,
  planBoardName,
  startPeersName,
  workBoardName,
} from './thread-coordination.ts'
import type { CoordinationAccess, TeamReply, ThreadCoordination } from './thread-coordination.ts'
import { openCommandSessions } from './thread-projections.ts'
import { projectOpenTasks } from './thread-status.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { settleToolCall } from './tool-pipeline.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import type { ToolCallIdentity, ToolFailure } from './tool-registry.ts'
import type { CallStage, RunWait, StagedCall } from './worker-calls.ts'

const decodeGoal = Schema.decodeUnknownOption(BoardGoal, { onExcessProperty: 'error' })
const decodeStart = Schema.decodeUnknownOption(BoardStart, { onExcessProperty: 'error' })
const isWork = Schema.is(BoardMemberWork)
const decodeRecovery = Schema.decodeUnknownOption(BoardRecover, { onExcessProperty: 'error' })
const isRecovery = Schema.is(BoardRecover)
const unavailable = 'Team planning is unavailable for this run.'

type TeamCalls = {
  readonly phase: Streaming
  readonly store: ThreadStore['Service']
  readonly coordination: ThreadCoordination['Service']
  readonly project: ToolOutcomeProjection
  readonly waits: Array<RunWait>
  readonly finishEarlier: () => Effect.Effect<unknown, ThreadStoreError>
  readonly refuse: (
    toolCallId: ToolCallId,
    message: string,
  ) => Effect.Effect<void, ThreadStoreError>
}

const settlesAttempt = ({ name, arguments: args }: StagedCall) =>
  name === workBoardName && isWork(args) && 'attempt' in args.action

const needsConfirmation = ({ name, arguments: args }: StagedCall) =>
  isTeamProposal(name) || (name === workBoardName && isRecovery(args))

const planningTools = new Set([boardName, planBoardName])

export const orderedTeamStages = (
  stages: ReadonlyMap<string, CallStage>,
  refuse: TeamCalls['refuse'],
) => {
  let proposal: string | undefined
  let priorCall = false
  let otherWork = false
  let settling = false

  const separateProposal: CallStage = ({ toolCallId }) =>
    refuse(toolCallId, `Call ${proposal} alone. Check its result before taking another action.`)

  const separateWork: CallStage = ({ toolCallId }) =>
    refuse(
      toolCallId,
      'Settle the Board attempt separately from other work. Check the result first.',
    )

  return (item: StagedCall) => {
    const { name } = item
    const stage = stages.get(name)

    if (proposal) {
      return separateProposal
    }

    if (stage && needsConfirmation(item)) {
      proposal = name

      return priorCall ? separateProposal : stage
    }

    priorCall = true

    if (planningTools.has(name)) {
      return stage
    }

    if (settling) {
      return separateWork
    }

    if (stage && settlesAttempt(item)) {
      settling = true

      return otherWork ? separateWork : stage
    }

    otherWork = true

    return stage
  }
}

const outstanding = Effect.fnUntraced(function* (
  { pendingCells, request, waitingForThread }: Streaming,
  history: ReadonlyArray<ThreadEvent>,
) {
  return (
    !pendingCells ||
    waitingForThread ||
    projectOpenTasks(history, request.runId).length > 0 ||
    openCommandSessions(history).size > 0 ||
    (yield* pendingCells)
  )
})

const recoveryProposal = (
  item: StagedCall,
  identity: ToolCallIdentity,
  { recoverAttempt }: ThreadCoordination['Service'],
  access: false | CoordinationAccess,
) => {
  const command = decodeRecovery(item.arguments)

  return recoverAttempt && access === 'Board' && Option.isSome(command)
    ? () => recoverAttempt(identity, command.value)
    : unavailable
}

const prepareProposal = (
  item: StagedCall,
  identity: ToolCallIdentity,
  service: ThreadCoordination['Service'],
  access: false | CoordinationAccess,
): string | (() => Effect.Effect<TeamReply, ToolFailure>) => {
  const { name, arguments: args } = item
  const { openTeam, startPeers } = service

  if (name === workBoardName) {
    return recoveryProposal(item, identity, service, access)
  }

  if (name === startPeersName) {
    if (!startPeers || access !== 'Board') {
      return unavailable
    }

    const command = decodeStart(args)

    return Option.isSome(command)
      ? () => startPeers(identity, command.value)
      : 'Provide the Board revision and a batch of peers with a title, task and checkout each.'
  }

  if (!openTeam || !access) {
    return unavailable
  }

  const goal = decodeGoal(args)

  return Option.isSome(goal)
    ? () => openTeam(identity, goal.value)
    : 'Provide only a short goal and completion criteria.'
}

export const teamCallStages = ({
  phase,
  store,
  coordination,
  project,
  waits,
  finishEarlier,
  refuse,
}: TeamCalls): ReadonlyArray<readonly [string, CallStage]> => {
  const { request, run, stop, notice, executeCall, refuseProposal } = phase
  const { threadId, runId } = request

  const propose = Effect.fnUntraced(function* (item: StagedCall) {
    const { toolCallId } = item
    const identity = { threadId, runId, toolCallId }
    const access = yield* coordination.allowed(threadId, runId)
    const submit = prepareProposal(item, identity, coordination, access)

    if (typeof submit === 'string') {
      return yield* refuse(toolCallId, submit)
    }

    yield* store.append(threadId, { _tag: 'ToolCallStarted', runId, toolCallId })

    if (Deferred.isDoneUnsafe(stop)) {
      return yield* Effect.asVoid(settleToolCall(store, project, identity, { _tag: 'Cancelled' }))
    }

    const result = yield* Effect.result(submit())

    if (Result.isFailure(result)) {
      return yield* refuse(toolCallId, result.failure.message)
    }

    const reply = result.success

    if (reply._tag === 'Confirm') {
      if (
        (item.name === startPeersName) !== (reply.proposal.expansion !== undefined) ||
        (item.name === workBoardName) !== (reply.proposal.recovery !== undefined)
      ) {
        return yield* refuse(toolCallId, unavailable)
      }

      waits.push({
        _tag: 'QuestionAsked',
        runId,
        toolCallId,
        questions: [reply.question],
        team: reply.proposal,
      })

      return
    }

    yield* settleToolCall(store, project, identity, {
      _tag: 'Completed',
      content: reply._tag === 'Saved' ? reply.content : JSON.stringify(reply.receipt),
    })
  })

  const stage: CallStage = (item) =>
    Effect.gen(function* () {
      yield* finishEarlier()

      const history = yield* store.readForRun(threadId)
      const origin = planningOrigin(history, threadId, runId)
      const proposal = needsConfirmation(item)

      if (
        Deferred.isDoneUnsafe(stop) ||
        !origin ||
        ((proposal || item.name === invitePeerName) && origin.kind !== 'User')
      ) {
        return yield* refuse(item.toolCallId, unavailable)
      }

      if (proposal) {
        return yield* Effect.uninterruptible(propose(item))
      }

      if (settlesAttempt(item) && (yield* outstanding(phase, history))) {
        return yield* refuse(
          item.toolCallId,
          'Finish workers and commands and collect pending cells before settling the Board attempt.',
        )
      }

      const { name, toolCallId, arguments: args } = item

      yield* executeCall(
        threadId,
        run,
        { name, toolCallId, arguments: args },
        project,
        stop,
        notice,
      )
    })

  const blocked: CallStage = ({ toolCallId }) => refuse(toolCallId, unavailable)

  return [openTeamName, startPeersName, ...boardCalls].flatMap((name) => {
    if (isTeamProposal(name) && refuseProposal) {
      return [[name, blocked] as const]
    }

    return request.tools.some((tool) => tool.name === name) ? [[name, stage] as const] : []
  })
}
