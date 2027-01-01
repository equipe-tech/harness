import { eventWriter } from '@harness/agent-loop/event-writer'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { BoardError, BoardSnapshot } from '@harness/contracts/board'
import type { BoardReview, ObjectiveId } from '@harness/contracts/board'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessObjective } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import {
  checkBoardBudget,
  recordBoardChange,
  recordedBoardChange,
  requireBoardSettlement,
  savedBoardTasks,
} from './board-journal.ts'
import { readyBoardTasks } from './board-tasks.ts'
import { guardBoardCall } from './board-waits.ts'
import { jsonDigest } from './json-digest.ts'

type Sql = SqlClient.SqlClient

const reviewable = (sql: Sql, objective: ObjectiveId) =>
  sql`
    SELECT 1 FROM board_review_ready WHERE objective=${objective}
  `.pipe(Effect.map((rows) => rows.length > 0))

export const boardSnapshot = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
) {
  const { revision, origin, goal, criteria, paused, reviewer, generation, sealed } =
    yield* accessObjective(sql, actor, objective)

  const tasks = yield* savedBoardTasks(sql, objective)

  const status =
    sealed !== null ? 'Sealed' : (yield* reviewable(sql, objective)) ? 'Ready' : 'Working'

  return yield* Schema.decodeUnknownEffect(BoardSnapshot)({
    objective,
    revision,
    origin,
    goal,
    criteria,
    tasks,
    review: { reviewer, generation, status },
    paused: paused === 1,
    ready: paused || sealed !== null ? [] : readyBoardTasks(tasks),
  })
})

const seal = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
  decision: BoardReview,
) {
  const { revision, generation, assessment, report } = decision

  const [sealed] = yield* sql`
    UPDATE board_reviewers SET sealed_revision=${revision}
      WHERE objective=${objective} AND reviewer=${actor.threadId} AND generation=${generation}
        AND sealed_revision IS NULL AND EXISTS (
          SELECT 1 FROM board_review_ready WHERE objective=${objective} AND revision=${revision}
        )
      RETURNING objective
  `

  if (!sealed) {
    return yield* new BoardError({ reason: 'NotReady' })
  }

  yield* sql`
    UPDATE board_waits SET state='Cancelled'
    WHERE objective=${objective} AND settled=0 AND state<>'Cancelled'
  `

  const [saved] = yield* sql<{ readonly deliveryId: string }>`
    INSERT INTO board_reports(objective,revision,generation,delivery_id,assessment,text)
      VALUES(${objective},${revision},${generation},${crypto.randomUUID()},${assessment},${report})
      RETURNING delivery_id AS deliveryId
  `

  if (!saved) {
    return yield* new BoardError({ reason: 'Unavailable' })
  }

  return saved.deliveryId
})

export const reviewObjective = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  identity: ToolCallIdentity,
  objective: ObjectiveId,
  decision: BoardReview,
  end: Extract<ThreadEventData, { _tag: 'ResponseEnded' }>,
) {
  const current = yield* accessObjective(sql, actor, objective)

  if (
    identity.nested ||
    actor.kind !== 'User' ||
    current.reviewer !== actor.threadId ||
    current.paused
  ) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const { revision, generation } = decision

  if (current.revision !== revision || current.generation !== generation) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  const command = JSON.stringify(['Review', jsonDigest(decision)])

  if (yield* recordedBoardChange(sql, actor, command, false)) {
    return
  }

  if (current.sealed !== null) {
    return yield* new BoardError({ reason: 'Conflict' })
  }

  yield* checkBoardBudget(sql, actor)

  yield* requireBoardSettlement(sql, actor)

  yield* savedBoardTasks(sql, objective)

  yield* guardBoardCall(sql, actor, identity, decision, end)

  const deliveryId = yield* seal(sql, actor, objective, decision)

  const receipt = yield* recordBoardChange(sql, actor, command, { objective, revision })
  const write = eventWriter(sql)
  const { threadId, runId } = actor
  const { toolCallId } = identity

  yield* write(threadId, { _tag: 'ToolCallStarted', runId, toolCallId })

  yield* write(threadId, {
    _tag: 'ToolCallFinished',
    runId,
    toolCallId,
    outcome: { _tag: 'Completed', content: JSON.stringify(receipt) },
  })

  yield* write(threadId, end)

  return deliveryId
})
