import {
  BoardError,
  BoardReceipt,
  BoardTask,
  boardLimits,
  settlesAttempt,
} from '@harness/contracts/board'
import type { BoardAction, ObjectiveId } from '@harness/contracts/board'
import { Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard, activeGuarantee } from './board-access.ts'
import type { BoardExecution } from './board-execution.ts'
import { refreshBoardSignals } from './board-signals.ts'
import { changeBoardTask, heldAttempt, isFinished, nextVersion } from './board-tasks.ts'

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

export const saveNewChange = Effect.fnUntraced(function* <E>(
  sql: Sql,
  actor: BoardExecution,
  command: string,
  change: Effect.Effect<BoardReceipt, E>,
  policy: 'Change' | 'Settle' = 'Change',
) {
  if (policy !== 'Settle') {
    yield* checkBoardBudget(sql, actor)
  }

  return yield* recordBoardChange(sql, actor, command, yield* change)
})

export const saveChange = Effect.fnUntraced(function* <E>(
  ...[sql, actor, command, change, policy]: Parameters<typeof saveNewChange<E>>
) {
  return (
    (yield* recordedBoardChange(sql, actor, command)) ??
    (yield* saveNewChange(sql, actor, command, change, policy))
  )
})

export const advanceBoard = Effect.fnUntraced(function* (sql: Sql, objective: ObjectiveId) {
  const [advanced] = yield* sql<{ readonly revision: number }>`
    UPDATE board_objectives SET revision = revision + 1 WHERE id = ${objective} RETURNING revision
  `

  return advanced
    ? { objective, revision: advanced.revision }
    : yield* new BoardError({ reason: 'Unavailable' })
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
  signalled: ReadonlyArray<BoardTask> = before,
) {
  const after = new Map(before.map((task) => [task.id, task]))
  const stored: Array<BoardTask> = []
  const changed = new Set(changes.map(({ id }) => id))

  for (const change of changes) {
    const prior = after.get(change.id)
    const task = { ...change, version: nextVersion(change, prior) }

    stored.push(task)

    const held = heldAttempt(task)
    const started = held && !before.some((prior) => heldAttempt(prior)?.attempt === held.attempt)

    yield* sql`
      INSERT INTO board_tasks(id, objective, position, body, owner, since, finished)
      VALUES (${task.id}, ${objective}, ${after.size}, ${JSON.stringify(task)},
        ${held?.member ?? null}, ${started ? sequence : null}, ${isFinished(task) ? revision : null})
      ON CONFLICT(id) DO UPDATE SET body = excluded.body, owner = excluded.owner,
        since = CASE WHEN excluded.owner IS NULL THEN NULL ELSE COALESCE(excluded.since, since) END,
        finished = CASE WHEN excluded.finished IS NULL THEN NULL
          ELSE COALESCE(finished, excluded.finished) END
    `

    after.set(task.id, task)
  }

  if ([...before, ...stored].some(({ id, guaranteed }) => guaranteed && changed.has(id))) {
    yield* sql`UPDATE board_reviewers SET changes = changes + 1 WHERE objective = ${objective}`
  }

  yield* refreshBoardSignals(sql, objective, {
    actor: threadId,
    revision,
    before: signalled,
    after: [...after.values()],
  })

  return stored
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

  if (!held || (action._tag !== 'Claim' && !settlesAttempt(action))) {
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

const claimedAttempt = ({ state }: BoardTask) => (state._tag === 'Claimed' ? [state.attempt] : [])

const changeReceipt = (
  { _tag }: BoardAction,
  changes: ReadonlyArray<BoardTask>,
): Omit<BoardReceipt, 'objective' | 'revision'> => {
  if (_tag === 'Create') {
    const [attempt] = changes.flatMap(claimedAttempt)

    return { created: changes.map(({ id }) => id), ...(attempt && { attempt }) }
  }

  const [task] = changes

  if (!task) {
    return {}
  }

  const [attempt] = claimedAttempt(task)

  return {
    task: task.id,
    version: task.version,
    ...(attempt && { attempt }),
    ...(_tag === 'Claim' && { claimed: task }),
  }
}

export const applyBoardAction = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  action: BoardAction,
) {
  const board = yield* accessBoard(sql, actor)
  const { objective } = board

  if (
    action._tag === 'Create' &&
    action.tasks.some(({ guaranteed }) => guaranteed) &&
    !activeGuarantee(board)
  ) {
    return yield* new BoardError({ reason: 'InvalidInput' })
  }

  const receipt = yield* advanceBoard(sql, objective)
  const tasks = yield* savedBoardTasks(sql, objective)
  const changes = yield* changeBoardTask(tasks, action, actor)

  yield* requireSettlement(sql, actor, objective, action)

  const stored = yield* storeTasks(sql, actor, receipt, tasks, changes)

  return { ...receipt, ...changeReceipt(action, stored) }
})
