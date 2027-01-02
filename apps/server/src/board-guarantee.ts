import type {
  BoardCriteria,
  BoardGuarantee,
  BoardTask,
  ObjectiveId,
} from '@harness/contracts/board'
import { Effect, Struct } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard, activeGuarantee, boardFailure } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import {
  advanceBoard,
  recordedBoardChange,
  savedBoardTasks,
  saveNewChange,
  storeTasks,
} from './board-journal.ts'
import { askUnlessApproved } from './board-proposal.ts'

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

export const applyGuarantee = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  { criteria, tasks: counted }: Pick<BoardGuarantee, 'criteria' | 'tasks'>,
) {
  const board = yield* accessBoard(sql, actor)
  const { objective } = board

  if (actor.messagedAt === undefined || !actor.mayCoordinate) {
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

  const unmarked = saved.map(withoutGuarantee)

  const changes = unmarked.flatMap((task, index): ReadonlyArray<BoardTask> => {
    if (counted.includes(task.id)) {
      return [{ ...task, guaranteed: true }]
    }

    return saved[index]?.guaranteed ? [task] : []
  })

  const receipt = yield* advanceBoard(sql, objective)

  yield* storeTasks(sql, actor, receipt, saved, changes, unmarked)

  return receipt
})

const changeCriteria = Effect.fnUntraced(function* (
  sql: Sql,
  objective: ObjectiveId,
  criteria: string | null,
) {
  const receipt = yield* advanceBoard(sql, objective)

  yield* sql`
    UPDATE board_reviewers SET criteria=${criteria}, generation=generation+1
    WHERE objective=${objective}
  `

  if (criteria === null) {
    yield* retireReview(sql, objective)
  }

  return receipt
})

export const changeGuarantee = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  { action: { criteria } }: BoardCriteria,
) {
  const board = yield* accessBoard(sql, actor)
  const command = JSON.stringify(['Criteria', { criteria }])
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

  const question = yield* askUnlessApproved(
    sql,
    actor,
    { _tag: 'Criteria', objective, generation, criteria },
    { current: guarantee.criteria },
  )

  return (
    question ?? {
      _tag: 'Opened' as const,
      receipt: yield* saveNewChange(sql, actor, command, changeCriteria(sql, objective, criteria)),
    }
  )
})
