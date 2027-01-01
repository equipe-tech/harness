import { BoardGoal } from '@harness/contracts/board'
import type { ToolCallId } from '@harness/contracts/ids'
import { Deferred, Effect, Option, Result, Schema } from 'effect'

import { planningOrigin } from './run-authority.ts'
import type { Streaming } from './run-response.ts'
import { boardName, invitePeerName, openTeamName, planBoardName } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'
import type { ThreadStore, ThreadStoreError } from './thread-store.ts'
import { settleToolCall } from './tool-pipeline.ts'
import type { ToolOutcomeProjection } from './tool-pipeline.ts'
import type { CallStage, RunWait, StagedCall } from './worker-calls.ts'

const decodeGoal = Schema.decodeUnknownOption(BoardGoal, { onExcessProperty: 'error' })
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

export const teamCallStages = ({
  phase: { request, run, stop, notice, executeCall, refuseOpening },
  store,
  coordination,
  project,
  waits,
  finishEarlier,
  refuse,
}: TeamCalls): ReadonlyArray<readonly [string, CallStage]> => {
  const { threadId, runId } = request

  const open = Effect.fnUntraced(function* ({ toolCallId, arguments: args }: StagedCall) {
    const goal = decodeGoal(args)

    if (Option.isNone(goal)) {
      return yield* refuse(toolCallId, 'Provide only a short goal and completion criteria.')
    }

    if (!coordination.openTeam || !(yield* coordination.allowed(threadId, runId))) {
      return yield* refuse(toolCallId, unavailable)
    }

    const identity = { threadId, runId, toolCallId }

    yield* store.append(threadId, { _tag: 'ToolCallStarted', runId, toolCallId })

    if (Deferred.isDoneUnsafe(stop)) {
      return yield* Effect.asVoid(settleToolCall(store, project, identity, { _tag: 'Cancelled' }))
    }

    const result = yield* Effect.result(coordination.openTeam(identity, goal.value))

    if (Result.isFailure(result)) {
      return yield* refuse(toolCallId, result.failure.message)
    }

    const reply = result.success

    if (reply._tag === 'Confirm') {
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
      content: JSON.stringify(reply.receipt),
    })
  })

  const stage: CallStage = (item) =>
    Effect.gen(function* () {
      yield* finishEarlier()

      const history = yield* store.readForRun(threadId)
      const origin = planningOrigin(history, threadId, runId)

      if (
        Deferred.isDoneUnsafe(stop) ||
        !origin ||
        ((item.name === openTeamName || item.name === invitePeerName) && origin.kind !== 'User')
      ) {
        return yield* refuse(item.toolCallId, unavailable)
      }

      if (item.name === openTeamName) {
        return yield* Effect.uninterruptible(open(item))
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

  return [openTeamName, boardName, planBoardName, invitePeerName].flatMap((name) => {
    if (name === openTeamName && refuseOpening) {
      return [[name, blocked] as const]
    }

    return request.tools.some((tool) => tool.name === name) ? [[name, stage] as const] : []
  })
}
