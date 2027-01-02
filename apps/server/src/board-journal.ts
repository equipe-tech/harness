import { BoardError, BoardReceipt, BoardTask, boardLimits } from '@harness/contracts/board'
import type { BoardAction, ObjectiveId } from '@harness/contracts/board'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard, activeGuarantee } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import { refreshBoardSignals } from './board-signals.ts'
import { changeBoardTask, heldAttempt, isFinished } from './board-tasks.ts'

type Sql = SqlClient.SqlClient

const receiptFromJson = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardReceipt))

export const savedOperation = (sql: Sql, { operation }: BoardExecution) =>
  sql<{ readonly command: string; readonly receipt: string }>`
    SELECT command, receipt FROM board_operations WHERE id = ${operation}
  `.pipe(
    Effect.flatMap(([saved]) =>
      saved
        ? Effect.map(receiptFromJson(saved.receipt), (receipt) => ({ ...saved, receipt }))
        : Effect.succeed(undefined),
    ),
  )

export const recordedBoardChange = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  command: string,
) {
  const saved = yield* savedOperation(sql, actor)

  if (!saved) {
    return
  }

  yield* accessBoard(sql, actor)

  return command === saved.command ? saved.receipt : yield* new BoardError({ reason: 'Conflict' })
})

export const bindBoardRun = (sql: Sql, actor: BoardExecution, objective: ObjectiveId) => sql`
  INSERT INTO board_runs(thread_id, run_id, objective, input_id, revoked)
  VALUES (${actor.threadId}, ${actor.runId}, ${objective}, ${actor.inputId}, 0)
  ON CONFLICT DO NOTHING
`

export const recordBoardChange = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  command: string,
  receipt: BoardReceipt,
) {
  const [recorded] = yield* sql`
    INSERT INTO board_operations(id, actor, run_id, objective, command, receipt)
    VALUES (${actor.operation}, ${actor.threadId}, ${actor.runId}, ${receipt.objective},
      ${command}, ${JSON.stringify(receipt)}) RETURNING id
  `

  const [advanced] = yield* sql`
    UPDATE team_boards SET revision = revision + 1
    WHERE room = (SELECT room FROM board_objectives WHERE id = ${receipt.objective})
    RETURNING revision
  `

  if (!recorded || !advanced) {
    return yield* new BoardError({ reason: 'Unavailable' })
  }

  yield* bindBoardRun(sql, actor, receipt.objective)

  return receipt
})

export const checkBoardBudget = Effect.fnUntraced(function* (sql: Sql, actor: BoardExecution) {
  const [limit] = yield* sql`
    SELECT 1 FROM board_operations WHERE actor = ${actor.threadId} AND run_id = ${actor.runId}
    LIMIT 1 OFFSET ${boardLimits.mutations - 1}
  `

  if (limit) {
    return yield* new BoardError({ reason: 'Limit' })
  }
})

export const advanceBoard = Effect.fnUntraced(function* (
  sql: Sql,
  { objective, revision }: Pick<BoardReceipt, 'objective' | 'revision'>,
) {
  const [advanced] = yield* sql`
    UPDATE board_objectives SET revision = revision + 1
    WHERE id = ${objective} AND revision = ${revision} RETURNING id
  `

  if (!advanced) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  return { objective, revision: revision + 1 }
})

const decodeTasks = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      body: Schema.fromJsonString(BoardTask),
    }),
  ),
)

export const savedBoardTasks = (sql: Sql, objective: ObjectiveId) =>
  sql`SELECT body FROM board_tasks WHERE objective = ${objective} ORDER BY position`.pipe(
    Effect.flatMap(decodeTasks),
    Effect.map((rows) => rows.map(({ body }) => body)),
  )

export const storeTasks = Effect.fnUntraced(function* (
  sql: Sql,
  { threadId, sequence }: Pick<BoardExecution, 'threadId' | 'sequence'>,
  { objective, revision }: Pick<BoardReceipt, 'objective' | 'revision'>,
  before: ReadonlyArray<BoardTask>,
  changes: ReadonlyArray<BoardTask>,
) {
  const after = new Map(before.map((task) => [task.id, task]))

  for (const task of changes) {
    const held = heldAttempt(task)
    const started = held && !before.some((prior) => heldAttempt(prior)?.attempt === held.attempt)

    yield* sql`
      INSERT INTO board_tasks(id, objective, position, body, owner, since, finished)
      VALUES (${task.id}, ${objective}, ${before.length}, ${JSON.stringify(task)},
        ${held?.member ?? null}, ${started ? sequence : null}, ${isFinished(task) ? revision : null})
      ON CONFLICT(id) DO UPDATE SET body = excluded.body, owner = excluded.owner,
        since = CASE WHEN excluded.owner IS NULL THEN NULL ELSE COALESCE(excluded.since, since) END,
        finished = CASE WHEN excluded.finished IS NULL THEN NULL
          ELSE COALESCE(finished, excluded.finished) END
    `

    after.set(task.id, task)
  }

  yield* refreshBoardSignals(sql, objective, {
    actor: threadId,
    revision,
    before,
    after: [...after.values()],
  })
})

const requireSettlement = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  objective: ObjectiveId,
  action: BoardAction,
) {
  const [held] = yield* sql<{ readonly since: number }>`
    SELECT since FROM board_tasks WHERE owner = ${actor.threadId} AND objective = ${objective}
  `

  if (!held || (action._tag !== 'Claim' && !('attempt' in action))) {
    return
  }

  const { open, uncertain } = yield* actor.work(sql, held.since)

  if (open.length) {
    return yield* new BoardError({ reason: 'Busy', work: open })
  }

  if (uncertain.length && action._tag !== 'Claim') {
    return yield* new BoardError({ reason: 'Uncertain', work: uncertain })
  }
})

export const applyBoardAction = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  revision: number,
  action: BoardAction,
) {
  const board = yield* accessBoard(sql, actor)
  const { objective } = board

  if (action._tag === 'Create' && action.guaranteed && !activeGuarantee(board)) {
    return yield* new BoardError({ reason: 'InvalidInput' })
  }

  const receipt = yield* advanceBoard(sql, { objective, revision })
  const tasks = yield* savedBoardTasks(sql, objective)
  const changes = yield* changeBoardTask(tasks, action, actor)

  yield* requireSettlement(sql, actor, objective, action)

  yield* storeTasks(sql, actor, receipt, tasks, changes)

  const [task] = changes

  return {
    ...receipt,
    task: task.id,
    ...(task.state._tag === 'Claimed' && { attempt: task.state.attempt }),
  }
})
