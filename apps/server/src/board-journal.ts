import { BoardError, BoardReceipt, BoardTask, boardLimits } from '@harness/contracts/board'
import type { BoardInvitation, BoardMutation, ObjectiveId } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { RoomId } from '@harness/contracts/ids'
import { Clock, Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessObjective } from './board-access.ts'
import { checkWorkerWithdrawals } from './board-execution.ts'
import type { BoardExecution } from './board-execution.ts'
import { refreshBoardSignals } from './board-signals.ts'
import { changeBoardTask } from './board-tasks.ts'

type Sql = SqlClient.SqlClient

const receiptFromJson = Schema.decodeUnknownEffect(Schema.fromJsonString(BoardReceipt))

type SavedOperation = {
  readonly id: string
  readonly command: string
  readonly receipt: string
}

const formation = (sql: Sql, actor: BoardExecution) =>
  sql<SavedOperation>`
    SELECT p.id, p.command, p.receipt FROM board_operations p
    JOIN board_objectives o ON o.id = p.objective
    WHERE o.origin = ${actor.threadId} AND o.input_id = ${actor.inputId}
      AND p.actor = o.origin AND p.run_id = ${actor.runId}
      AND json_extract(p.command, '$[0]') = 'Open'
    LIMIT 1
  `.pipe(Effect.map(([row]) => row))

export const recordedBoardChange = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  command: string,
  forming: boolean,
) {
  const [bound] = yield* sql<SavedOperation>`
    SELECT id, command, receipt FROM board_operations
    WHERE id = COALESCE(
      (SELECT operation FROM board_formation_replays WHERE id = ${actor.operation}),
      ${actor.operation}
    )
  `

  const operation = bound ?? (forming ? yield* formation(sql, actor) : undefined)

  if (!operation) {
    return
  }

  const receipt = yield* receiptFromJson(operation.receipt)

  yield* accessObjective(sql, actor, receipt.objective)

  if (command !== operation.command) {
    return yield* new BoardError({ reason: 'Conflict' })
  }

  if (!bound) {
    yield* sql`
      INSERT INTO board_formation_replays(id, operation)
      VALUES (${actor.operation}, ${operation.id})
    `
  }

  return receipt
})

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

  yield* sql`
    UPDATE board_reviewers SET cause=${actor.threadId}, cause_at=${yield* Clock.currentTimeMillis}
    WHERE objective=${receipt.objective} AND sealed_revision IS NULL
  `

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
  { objective, revision }: Pick<BoardMutation, 'objective' | 'revision'>,
) {
  const [advanced] = yield* sql`
    UPDATE board_objectives SET revision = revision + 1
    WHERE id = ${objective} AND revision = ${revision} AND EXISTS (
      SELECT 1 FROM board_reviewers WHERE objective=${objective} AND sealed_revision IS NULL
    ) RETURNING id
  `

  if (!advanced) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  return { objective, revision: revision + 1 }
})

export const reserveMember = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  input: BoardInvitation,
) {
  const { origin, room, paused } = yield* accessObjective(sql, actor, input.objective)

  if (paused || actor.kind !== 'User' || actor.threadId !== origin || input.member === origin) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const [eligible] = yield* sql`
    SELECT 1 FROM room_members m JOIN threads t ON t.id = m.thread_id
    WHERE m.room = ${room} AND t.id = ${input.member} AND t.read_only = 0
      AND NOT EXISTS (SELECT 1 FROM thread_starts WHERE id = t.id)
  `

  if (!eligible) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const receipt = yield* advanceBoard(sql, input)
  const inputId = InputId.make('invitation:' + actor.operation)

  yield* reserveInvitation(sql, inputId, input, origin)

  return { ...receipt, inputId }
})

export const reserveInvitation = Effect.fnUntraced(function* (
  sql: Sql,
  inputId: InputId,
  input: Pick<BoardInvitation, 'member' | 'objective'>,
  origin: BoardExecution['threadId'],
) {
  const [reserved] = yield* sql`
    INSERT INTO board_invitations(input_id, objective, thread_id, source, retired)
    SELECT ${inputId}, ${input.objective}, ${input.member}, ${origin}, 0
    WHERE (SELECT count(*) FROM board_invitations WHERE objective = ${input.objective})
      < ${boardLimits.starts}
    RETURNING input_id
  `

  if (!reserved) {
    return yield* new BoardError({ reason: 'Limit' })
  }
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

export const requireBoardSettlement = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
) {
  const [pending] = yield* sql`
    SELECT 1 FROM background_waits WHERE thread_id = ${actor.threadId} AND run_id = ${actor.runId}
    LIMIT 1
  `

  yield* checkWorkerWithdrawals(sql, actor)

  if (actor.outstanding || pending) {
    return yield* new BoardError({ reason: 'Busy' })
  }
})

const foldWaitRetirements = Effect.fnUntraced(function* (
  sql: Sql,
  { objective, revision }: Pick<BoardReceipt, 'objective' | 'revision'>,
) {
  const [extra] = yield* sql<{ readonly room: RoomId; readonly suspensions: number }>`
    SELECT room, revision - ${revision} AS suspensions FROM board_objectives
    WHERE id = ${objective} AND revision > ${revision}
  `

  if (extra) {
    yield* sql`UPDATE board_objectives SET revision = ${revision} WHERE id = ${objective}`

    yield* sql`UPDATE team_boards SET revision = revision - ${extra.suspensions} WHERE room = ${extra.room}`
  }
})

export const storeTask = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  receipt: Pick<BoardReceipt, 'objective' | 'revision'>,
  tasks: ReadonlyArray<BoardTask>,
  task: BoardTask,
) {
  const { state } = task
  const owner = state._tag === 'Claimed' || state._tag === 'Suspended' ? state.member : null

  yield* sql`
    INSERT INTO board_tasks(id, objective, position, body, owner)
    VALUES (${task.id}, ${receipt.objective}, ${tasks.length}, ${JSON.stringify(task)}, ${owner})
    ON CONFLICT(id) DO UPDATE SET body = excluded.body, owner = excluded.owner
  `

  yield* refreshBoardSignals(sql, receipt.objective, {
    actor: actor.threadId,
    revision: receipt.revision,
    tasks,
    task,
  })

  if (state._tag === 'Completed' || state._tag === 'Cancelled') {
    yield* foldWaitRetirements(sql, receipt)
  }

  return {
    ...receipt,
    task: task.id,
    ...(state._tag === 'Claimed' && { attempt: state.attempt }),
  }
})

export const applyBoardMutation = Effect.fnUntraced(function* (
  sql: Sql,
  actor: BoardExecution,
  input: BoardMutation,
  directedByUser: boolean,
) {
  const { objective, action } = input

  const { paused } = yield* accessObjective(sql, actor, objective)

  if (paused && !('attempt' in action)) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const receipt = yield* advanceBoard(sql, input)
  const tasks = yield* savedBoardTasks(sql, objective)
  const [held] = yield* sql`SELECT 1 FROM board_tasks WHERE owner = ${actor.threadId}`
  const task = yield* changeBoardTask(tasks, action, { ...actor, directedByUser, busy: !!held })

  if ('attempt' in action) {
    yield* requireBoardSettlement(sql, actor)
  }

  return yield* storeTask(sql, actor, receipt, tasks, task)
})
