import { latestDecision, refusedProposal } from '@harness/agent-loop/run-authority'
import { BoardError, boardLimits } from '@harness/contracts/board'
import type { BoardAudience, BoardOpening, BoardProposal } from '@harness/contracts/board'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { boardAudience, coversAudience, currentBoard, openBoard } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import { applyGuarantee } from './board-guarantee.ts'
import { saveChange } from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'

type Sql = SqlClient.SqlClient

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
      ? yield* saveChange(
          sql,
          actor,
          JSON.stringify(['Open', criteria]),
          applyGuarantee(sql, actor, { criteria, tasks: [] }),
        )
      : { objective, revision },
  }
})
