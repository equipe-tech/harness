import {
  BoardCriteria,
  BoardMemberWork,
  BoardOpening,
  BoardRecover,
  BoardStart,
  BoardWait,
} from '@harness/contracts/board'
import type { BoardProposal } from '@harness/contracts/board'
import type { ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Deferred, Effect, Option, Result, Schema } from 'effect'

import { decodeReview } from './board-review-call.ts'
import type { ProviderError } from './model-provider.ts'
import { planningOrigin } from './run-authority.ts'
import type { PlanningOrigin } from './run-authority.ts'
import type { Streaming } from './run-response.ts'
import {
  boardCalls,
  boardName,
  invitePeerName,
  isBoardBoundary,
  isTeamProposal,
  openTeamName,
  planBoardName,
  reachesBoard,
  reviewBoardName,
  startPeersName,
  waitBoardName,
  workBoardName,
} from './thread-coordination.ts'
import type { CoordinationAccess, TeamReply, ThreadCoordination } from './thread-coordination.ts'
import { openCommandSessions, pendingInput } from './thread-projections.ts'
import { projectOpenTasks } from './thread-status.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { settleToolCall } from './tool-pipeline.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import { ToolFailure } from './tool-registry.ts'
import type { ToolCallIdentity } from './tool-registry.ts'
import type { CallStage, RunWait, StagedCall } from './worker-calls.ts'

const decodeOpening = Schema.decodeUnknownOption(BoardOpening, { onExcessProperty: 'error' })
const decodeStart = Schema.decodeUnknownOption(BoardStart, { onExcessProperty: 'error' })
const decodeWait = Schema.decodeUnknownOption(BoardWait, { onExcessProperty: 'error' })
const isWork = Schema.is(BoardMemberWork)
const decodeRecovery = Schema.decodeUnknownOption(BoardRecover, { onExcessProperty: 'error' })
const isRecovery = Schema.is(BoardRecover)
const decodeCriteria = Schema.decodeUnknownOption(BoardCriteria, { onExcessProperty: 'error' })
const isCriteria = Schema.is(BoardCriteria)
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
  isTeamProposal(name) ||
  (name === workBoardName && isRecovery(args)) ||
  (name === planBoardName && isCriteria(args))

const planningTools = new Set([boardName, planBoardName])

export const orderedTeamStages = (
  stages: ReadonlyMap<string, CallStage>,
  refuse: TeamCalls['refuse'],
) => {
  let exclusive: string | undefined
  let boardCall: StagedCall | undefined
  let priorCall = false
  let otherWork = false
  let settling = false

  const stageBoard: CallStage = (item) => {
    boardCall = item

    return Effect.void
  }

  const separate: CallStage = ({ toolCallId }) => {
    const message = `Call ${exclusive} alone. Check its result before taking another action.`
    const pending = boardCall

    boardCall = undefined

    return pending
      ? Effect.andThen(refuse(pending.toolCallId, message), refuse(toolCallId, message))
      : refuse(toolCallId, message)
  }

  const separateWork: CallStage = ({ toolCallId }) =>
    refuse(
      toolCallId,
      'Settle the Board attempt separately from other work. Check the result first.',
    )

  const workStage = (item: StagedCall, stage: CallStage | undefined) => {
    if (planningTools.has(item.name)) {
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

  const stageFor = (item: StagedCall) => {
    if (exclusive) {
      return separate
    }

    const { name } = item
    const boundary = isBoardBoundary(name)
    const stage = boundary ? stageBoard : stages.get(name)

    if (stage && (boundary || needsConfirmation(item))) {
      exclusive = name

      return priorCall ? separate : stage
    }

    priorCall = true

    return workStage(item, stage)
  }

  return { stageFor, pendingBoard: () => boardCall }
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

type BoardEnd = Extract<ThreadEventData, { _tag: 'ResponseEnded' }>

const prepareBoardCall = (
  { name, arguments: args }: StagedCall,
  identity: ToolCallIdentity,
  { parkBoard, reviewBoard }: ThreadCoordination['Service'],
  origin: PlanningOrigin,
  end: BoardEnd,
) => {
  if (name === reviewBoardName && reviewBoard && origin.kind === 'User') {
    const decision = decodeReview(args)

    return Option.isSome(decision)
      ? () =>
          reviewBoard(identity, decision.value, { ...end, decision: 'End' }).pipe(
            Effect.as('End' as const),
          )
      : 'Provide only the Board revision, reviewer generation, assessment and final report.'
  }

  if (name === waitBoardName && parkBoard) {
    const condition = decodeWait(args)

    if (
      Option.isNone(condition) ||
      (condition.value.until === 'Review' && condition.value.task !== undefined)
    ) {
      return 'Provide until (Ready, Help or Review). Only Ready and Help accept a task ID.'
    }

    return () => parkBoard(identity, condition.value, end).pipe(Effect.as('Park' as const))
  }

  return unavailable
}

const commitBoardCall = Effect.fnUntraced(function* (
  phase: Streaming,
  store: ThreadStore['Service'],
  coordination: ThreadCoordination['Service'] | undefined,
  call: StagedCall,
  end: BoardEnd,
  release: Effect.Effect<void, ProviderError>,
) {
  const { threadId, runId, tools } = phase.request

  if (!coordination || !tools.some(({ name }) => name === call.name)) {
    return yield* new ToolFailure({ message: unavailable })
  }

  const history = yield* store.readForRun(threadId)
  const origin = planningOrigin(history, threadId, runId)

  if (!origin || !reachesBoard(yield* coordination.allowed(threadId, runId))) {
    return yield* new ToolFailure({ message: unavailable })
  }

  const identity = { threadId, runId, toolCallId: call.toolCallId }
  const submit = prepareBoardCall(call, identity, coordination, origin, end)

  if (typeof submit === 'string') {
    return yield* new ToolFailure({ message: submit })
  }

  if (pendingInput(history).length > 0) {
    return yield* new ToolFailure({ message: `Handle pending input before calling ${call.name}.` })
  }

  if (phase.pendingWorkers.size || (yield* outstanding(phase, history))) {
    return yield* new ToolFailure({
      message: `Finish workers and commands and collect pending cells before calling ${call.name}.`,
    })
  }

  yield* release

  return yield* submit()
})

export const settleBoardCall = Effect.fnUntraced(function* (
  phase: Streaming,
  store: ThreadStore['Service'],
  coordination: ThreadCoordination['Service'] | undefined,
  call: StagedCall,
  end: Option.Option<BoardEnd>,
  successful: boolean,
  release: Effect.Effect<void, ProviderError>,
) {
  const { threadId, runId } = phase.request
  const stopped = Deferred.isDoneUnsafe(phase.stop)

  const result = yield* Effect.result(
    !stopped && successful && Option.isSome(end)
      ? commitBoardCall(phase, store, coordination, call, end.value, release)
      : Effect.fail(
          new ToolFailure({ message: `The response did not finish requesting ${call.name}.` }),
        ),
  )

  if (Result.isSuccess(result)) {
    return result.success
  }

  const { failure } = result

  if (failure._tag === 'ThreadStoreError') {
    return yield* failure
  }

  yield* store.appendBatch(threadId, [
    ...Option.toArray(end),
    {
      _tag: 'ToolCallFinished',
      runId,
      toolCallId: call.toolCallId,
      outcome: stopped ? { _tag: 'Cancelled' } : { _tag: 'Failed', message: failure.message },
    },
  ])

  if (failure._tag === 'ProviderError') {
    return yield* failure
  }

  return 'Continue' as const
})

type Proposal = () => Effect.Effect<TeamReply, ToolFailure>

const boardProposal = (
  { name, arguments: args }: StagedCall,
  identity: ToolCallIdentity,
  { recoverAttempt, changeCriteria, startPeers }: ThreadCoordination['Service'],
): string | Proposal => {
  if (name === workBoardName) {
    const command = decodeRecovery(args)

    return recoverAttempt && Option.isSome(command)
      ? () => recoverAttempt(identity, command.value)
      : unavailable
  }

  if (name === planBoardName) {
    const command = decodeCriteria(args)

    return changeCriteria && Option.isSome(command)
      ? () => changeCriteria(identity, command.value)
      : unavailable
  }

  if (!startPeers) {
    return unavailable
  }

  const command = decodeStart(args)

  return Option.isSome(command)
    ? () => startPeers(identity, command.value)
    : 'Provide the Board revision and a batch of peers with a title, task and checkout each.'
}

const prepareProposal = (
  item: StagedCall,
  identity: ToolCallIdentity,
  service: ThreadCoordination['Service'],
  access: false | CoordinationAccess,
): string | Proposal => {
  const { openTeam } = service

  if (item.name !== openTeamName) {
    return reachesBoard(access) ? boardProposal(item, identity, service) : unavailable
  }

  if (!openTeam || !access) {
    return unavailable
  }

  const opening = decodeOpening(item.arguments)

  return Option.isSome(opening)
    ? () => openTeam(identity, opening.value)
    : 'Provide no arguments, or only the criteria that the user set.'
}

const proposalTags = new Map<string, BoardProposal['_tag']>([
  [openTeamName, 'Open'],
  [startPeersName, 'Peers'],
  [workBoardName, 'Recover'],
  [planBoardName, 'Criteria'],
])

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
      if (proposalTags.get(item.name) !== reply.proposal._tag) {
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
        ((proposal || item.name === invitePeerName) && !origin.mayCoordinate)
      ) {
        return yield* refuse(item.toolCallId, unavailable)
      }

      if (proposal) {
        return yield* Effect.uninterruptible(propose(item))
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
