import { latestDecision } from '@harness/agent-loop/run-authority'
import type {
  BoardCriteria,
  BoardGuarantee,
  BoardProposal,
  BoardReceipt,
  BoardTask,
  ObjectiveId,
} from '@harness/contracts/board'
import { Effect, Equal, Struct } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard, activeGuarantee, boardFailure } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import {
  advanceBoard,
  checkBoardBudget,
  recordBoardChange,
  recordedBoardChange,
  savedBoardTasks,
  storeTasks,
} from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'

type Sql = SqlClient.SqlClient

const withoutGuarantee = (task: BoardTask): BoardTask => Struct.omit(task, ['guaranteed'])

export const retireReview = (sql: Sql, objective: ObjectiveId) =>
  Effect.all(
    [
      sql`UPDATE board_signal_causes SET active=0 WHERE objective=${objective} AND kind='Review'`,
      sql`
        UPDATE board_waits SET state='Cancelled'
        WHERE objective=${objective} AND until='Review' AND settled=0 AND state<>'Cancelled'
      `,
    ],
    { discard: true },
  )

export const startGuarantee = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  receipt: BoardReceipt,
  { criteria, tasks: counted }: Pick<BoardGuarantee, 'criteria' | 'tasks'>,
) {
  const board = yield* accessBoard(sql, actor)
  const { objective } = board

  if (!actor.directed || !actor.mayCoordinate) {
    return yield* boardFailure('Denied')
  }

  if (activeGuarantee(board)?.reviewer) {
    return yield* boardFailure('GuaranteeActive')
  }

  const saved = yield* savedBoardTasks(sql, objective)
  const known = new Map(saved.map((task) => [task.id, task]))

  for (const id of counted) {
    const state = known.get(id)?.state._tag

    if (!state || state === 'Cancelled') {
      return yield* boardFailure(state ? 'InvalidDependency' : 'NotFound')
    }
  }

  yield* retireReview(sql, objective)

  yield* sql`
    INSERT INTO board_reviewers(objective, criteria, reviewer, generation)
    VALUES (${objective}, ${criteria}, ${actor.threadId}, 1)
    ON CONFLICT(objective) DO UPDATE SET criteria=excluded.criteria, reviewer=excluded.reviewer,
      generation=generation+1, sealed_revision=NULL
  `

  const before = saved.map(withoutGuarantee)

  const changes = before.flatMap((task, index): ReadonlyArray<BoardTask> => {
    if (counted.includes(task.id)) {
      return [{ ...task, guaranteed: true }]
    }

    return saved[index]?.guaranteed ? [task] : []
  })

  yield* storeTasks(sql, actor, receipt, before, changes)
})

export const applyGuarantee = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  revision: number,
  guarantee: BoardGuarantee,
) {
  const { objective } = yield* accessBoard(sql, actor)
  const receipt = yield* advanceBoard(sql, { objective, revision })

  yield* startGuarantee(sql, actor, receipt, guarantee)

  return receipt
})

export const changeGuarantee = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  { revision, action: { criteria } }: BoardCriteria,
) {
  const board = yield* accessBoard(sql, actor)
  const command = JSON.stringify(['Criteria', { revision, criteria }])
  const saved = yield* recordedBoardChange(sql, actor, command)

  if (saved) {
    return { _tag: 'Opened' as const, receipt: saved }
  }

  const guarantee = activeGuarantee(board)

  if (!guarantee || !actor.mayCoordinate) {
    return yield* boardFailure('Denied')
  }

  const { objective } = board
  const { generation } = guarantee
  const proposal: BoardProposal = { _tag: 'Criteria', objective, generation, criteria }
  const decision = latestDecision(actor.decisions, 'Criteria')
  const matches = decision && Equal.equals(decision.proposal, proposal)

  if (matches && decision.action === 'Declined') {
    return yield* boardFailure('Denied')
  }

  if (!matches || decision.action !== 'Approved') {
    return yield* proposeTeam(sql, actor, proposal, { current: guarantee.criteria })
  }

  yield* checkBoardBudget(sql, actor)

  const receipt = yield* advanceBoard(sql, { objective, revision })

  yield* sql`
    UPDATE board_reviewers SET criteria=${criteria}, generation=generation+1
    WHERE objective=${objective}
  `

  if (criteria === null) {
    yield* retireReview(sql, objective)
  }

  return {
    _tag: 'Opened' as const,
    receipt: yield* recordBoardChange(sql, actor, command, receipt),
  }
})
