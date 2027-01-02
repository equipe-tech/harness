import { latestDecision, refusedProposal } from '@harness/agent-loop/run-authority'
import { BoardError, boardLimits } from '@harness/contracts/board'
import type {
  BoardAudience,
  BoardOpening,
  BoardProposal,
  ObjectiveId,
} from '@harness/contracts/board'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { boardAudience, coversAudience, currentBoard, openBoard } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import { startGuarantee } from './board-guarantee.ts'
import { advanceBoard, recordBoardChange, recordedBoardChange } from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'

type Sql = SqlClient.SqlClient

const guaranteed = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
  criteria: string,
) {
  const command = JSON.stringify(['Open', criteria])
  const saved = yield* recordedBoardChange(sql, actor, command)

  if (saved) {
    return saved
  }

  const receipt = yield* advanceBoard(sql, objective)

  yield* startGuarantee(sql, actor, receipt, { criteria, tasks: [] })

  return yield* recordBoardChange(sql, actor, command, receipt)
})

const approvedOpening = (
  { decisions }: BoardExecution,
  audience: BoardAudience,
  criteria: string | undefined,
) => {
  const decision = latestDecision(decisions, 'Open')

  return (
    decision?.action === 'Approved' &&
    decision.proposal.criteria === criteria &&
    coversAudience(decision.proposal.audience, audience)
  )
}

const newBoard = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  { criteria }: BoardOpening,
) {
  const allowed = actor.mayCoordinate && (criteria === undefined || actor.messagedAt !== undefined)

  if (!allowed || refusedProposal(actor.decisions, 'Open')) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const audience = yield* boardAudience(sql, actor.threadId)

  if (!audience) {
    return yield* openBoard(sql, actor.threadId, null, 0)
  }

  if (approvedOpening(actor, audience, criteria)) {
    return yield* openBoard(sql, actor.threadId, audience, boardLimits.starts)
  }

  const proposal: BoardProposal = { _tag: 'Open', audience, ...(criteria && { criteria }) }

  return yield* proposeTeam(sql, actor, proposal)
})

export const formBoard = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  opening: BoardOpening,
) {
  const { criteria } = opening
  const board = (yield* currentBoard(sql, actor)) ?? (yield* newBoard(sql, actor, opening))

  if ('_tag' in board) {
    return board
  }

  const { objective, revision } = board

  return {
    _tag: 'Opened' as const,
    receipt: criteria
      ? yield* guaranteed(sql, actor, objective, criteria)
      : { objective, revision },
  }
})
