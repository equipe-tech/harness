import {
  BoardError,
  BoardMutation,
  BoardReceipt,
  BoardRecover,
  BoardTaskId,
  ObjectiveId,
} from '@harness/contracts/board'
import type { BoardTask } from '@harness/contracts/board'
import { InputId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Effect, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'

import { changeBoardTask, readyBoardTasks } from './board-tasks.ts'

type Sql = SqlClient.SqlClient

type Condition = {
  readonly task: BoardTaskId
  readonly kind: 'Ready' | 'Block' | 'Resolution' | 'Complete'
}

type Cause = Condition & {
  readonly actor: ThreadId
  readonly revision: number
  readonly active: number
}

export type SignalMutation = Pick<Cause, 'actor' | 'revision'> & {
  readonly tasks: ReadonlyArray<BoardTask>
  readonly task: BoardTask
}

const help = ({ state, lastResolution }: BoardTask): Condition['kind'] | undefined => {
  switch (state._tag) {
    case 'Blocked':
      return 'Block'
    case 'Completed':
      return 'Complete'
    case 'Cancelled':
      return undefined
    default:
      return lastResolution && 'Resolution'
  }
}

const conditions = (tasks: ReadonlyArray<BoardTask>) => {
  const current = new Map<string, Condition>()

  for (const task of readyBoardTasks(tasks)) {
    current.set('Ready:' + task, { task, kind: 'Ready' })
  }

  for (const task of tasks) {
    const kind = help(task)

    if (kind) {
      current.set(kind + ':' + task.id, { task: task.id, kind })
    }
  }

  return current
}

const transition = ({ tasks, task, revision, actor }: SignalMutation) => {
  const position = tasks.findIndex(({ id }) => id === task.id)
  const updated = position < 0 ? [...tasks, task] : tasks.with(position, task)
  const before = conditions(tasks)
  const after = conditions(updated)
  const changes = new Map<string, Cause>()

  for (const [key, old] of before) {
    if (!after.has(key)) {
      changes.set(key, { ...old, revision, actor, active: 0 })
    }
  }

  for (const [key, current] of after) {
    if (!before.has(key)) {
      changes.set(key, { ...current, revision, actor, active: 1 })
    }
  }

  return { updated, changes }
}

const save = (sql: Sql, objective: ObjectiveId, changes: ReadonlyMap<string, Cause>) => {
  const rows = Array.from(changes.values(), (change) => ({ objective, ...change }))

  return Arr.isArrayNonEmpty(rows)
    ? Effect.asVoid(sql`
        INSERT INTO board_signal_causes ${sql.insert(rows)}
        ON CONFLICT(objective, task, kind) DO UPDATE SET
          actor=excluded.actor, revision=excluded.revision, active=excluded.active
      `)
    : Effect.void
}

const recovery = Schema.Struct({ objective: ObjectiveId, ...BoardRecover.fields })

const operation = Schema.decodeUnknownEffect(
  Schema.Struct({
    command: Schema.fromJsonString(
      Schema.Union([
        Schema.Tuple([Schema.Literal('Mutate'), BoardMutation, Schema.Boolean]),
        Schema.Tuple([Schema.Literal('Recover'), recovery, InputId]),
      ]),
    ),
    receipt: Schema.fromJsonString(Schema.Struct({ ...BoardReceipt.fields, task: BoardTaskId })),
  }),
)

type HistoricalMutation = {
  readonly operation: string
  readonly runId: RunId
  readonly threadId: ThreadId
  readonly command: string
  readonly receipt: string
}

const recoveredTask = (tasks: ReadonlyArray<BoardTask>, action: BoardRecover['action']) => {
  const task = tasks.find(({ id }) => id === action.task)

  if (
    !task ||
    (task.state._tag !== 'Claimed' && task.state._tag !== 'Suspended') ||
    task.state.attempt !== action.attempt
  ) {
    return Effect.fail(new BoardError({ reason: 'Unavailable' }))
  }

  return Effect.succeed<BoardTask>({ ...task, state: { _tag: 'Open' } })
}

const replay = Effect.fnUntraced(function* (
  entry: HistoricalMutation,
  objective: ObjectiveId,
  tasks: ReadonlyArray<BoardTask>,
) {
  const { command, receipt } = yield* operation(entry)
  const [kind, input, approval] = command

  const task = yield* kind === 'Recover'
    ? recoveredTask(tasks, input.action)
    : changeBoardTask(tasks, input.action, { ...entry, directedByUser: approval, busy: false })

  if (
    receipt.objective !== objective ||
    input.objective !== objective ||
    receipt.task !== task.id ||
    receipt.revision !== input.revision + 1
  ) {
    return yield* new BoardError({ reason: 'Unavailable' })
  }

  return transition({ tasks, task, actor: entry.threadId, revision: receipt.revision })
})

const restoreCauses = Effect.fnUntraced(function* (sql: Sql, objective: ObjectiveId) {
  const [legacy] = yield* sql`
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM board_signal_causes WHERE objective=${objective})
      AND EXISTS (SELECT 1 FROM board_tasks WHERE objective=${objective})
  `

  if (!legacy) {
    return
  }

  const history = yield* sql<HistoricalMutation>`
    SELECT id AS operation, actor AS threadId, run_id AS runId, command, receipt
    FROM board_operations WHERE objective=${objective} AND json_extract(command,'$[0]') IN ('Mutate','Recover')
    ORDER BY json_extract(receipt,'$.revision')
  `

  const latest = new Map<string, Cause>()
  let tasks: ReadonlyArray<BoardTask> = []

  for (const entry of history) {
    const result = yield* replay(entry, objective, tasks)

    tasks = result.updated

    for (const [key, cause] of result.changes) {
      latest.set(key, cause)
    }
  }

  yield* save(sql, objective, latest)
})

export const refreshBoardCauses = Effect.fnUntraced(function* (
  sql: Sql,
  objective: ObjectiveId,
  change?: SignalMutation,
) {
  if (change?.tasks.length !== 0) {
    yield* restoreCauses(sql, objective)
  }

  if (!change) {
    return true
  }

  const { changes } = transition(change)

  yield* save(sql, objective, changes)

  return changes.values().some(({ active }) => active === 1)
})
