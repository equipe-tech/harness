import { eventWriter } from '@harness/agent-loop/event-writer'
import type { ToolCallIdentity } from '@harness/agent-loop/tool-registry'
import { BoardError, BoardSnapshot } from '@harness/contracts/board'
import type { BoardReview, BoardTaskId } from '@harness/contracts/board'
import type { ThreadEventData } from '@harness/contracts/thread-event'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard, activeGuarantee } from './board-access.ts'
import type { TeamBoard } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import { retireReview } from './board-guarantee.ts'
import { recordBoardChange, recordedBoardChange, savedBoardTasks } from './board-journal.ts'
import { readyBoardTasks, reviewedTask } from './board-tasks.ts'
import { guardBoardCall } from './board-waits.ts'
import { jsonDigest } from './json-digest.ts'

type Sql = SqlClient.SqlClient

export const reviewState = (
  {
    criteria,
    reviewer,
    generation,
    sealed,
  }: Pick<TeamBoard, 'criteria' | 'reviewer' | 'generation' | 'sealed'>,
  reviewed: BoardTaskId | undefined,
) => {
  if (criteria === null || generation === null) {
    return
  }

  const status = sealed !== null ? 'Sealed' : reviewed ? 'Ready' : 'Working'

  return { criteria, reviewer, generation, status }
}

export const boardSnapshot = Effect.fnUntraced(function* (sql: Sql, actor: BoardExecution) {
  const board = yield* accessBoard(sql, actor)
  const { objective, revision, origin } = board
  const tasks = yield* savedBoardTasks(sql, objective)
  const review = reviewState(board, reviewedTask(tasks))

  const stopped = yield* sql<{ readonly task: BoardTaskId }>`
    SELECT task FROM board_stopped_tasks WHERE objective=${objective}
  `

  return yield* Schema.decodeUnknownEffect(BoardSnapshot)({
    objective,
    revision,
    origin,
    tasks,
    ...(review && { review }),
    ready: readyBoardTasks(tasks),
    stopped: stopped.map(({ task }) => task),
  })
})

const seal = Effect.fnUntraced(function* (
  sql: Sql,
  { threadId }: BoardExecution,
  { objective }: TeamBoard,
  { revision, generation, assessment, report }: BoardReview,
) {
  if (!reviewedTask(yield* savedBoardTasks(sql, objective))) {
    return yield* new BoardError({ reason: 'NotReady' })
  }

  yield* sql`UPDATE board_reviewers SET sealed_revision=${revision} WHERE objective=${objective}`

  yield* retireReview(sql, objective)

  const [saved] = yield* sql<{ readonly deliveryId: string }>`
    INSERT INTO board_reports(objective,revision,generation,reviewer,delivery_id,assessment,text)
      VALUES(${objective},${revision},${generation},${threadId},${crypto.randomUUID()},${assessment},${report})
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
  decision: BoardReview,
  end: Extract<ThreadEventData, { _tag: 'ResponseEnded' }>,
) {
  const board = yield* accessBoard(sql, actor)

  if (identity.nested || board.reviewer !== actor.threadId) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const { objective } = board
  const { revision, generation } = decision

  const command = JSON.stringify(['Review', jsonDigest(decision)])

  if (yield* recordedBoardChange(sql, actor, command)) {
    return { objective }
  }

  if (!activeGuarantee(board)) {
    return yield* new BoardError({ reason: 'Conflict' })
  }

  if (board.revision !== revision || board.generation !== generation) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  yield* guardBoardCall(sql, actor, identity, decision, end)

  const deliveryId = yield* seal(sql, actor, board, decision)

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

  return { objective, deliveryId }
})
