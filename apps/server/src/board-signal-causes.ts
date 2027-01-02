import type { BoardTask, BoardTaskId, ObjectiveId } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import { Array as Arr, Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

import { readyBoardTasks, reviewedTask } from './board-tasks.ts'

type Sql = SqlClient.SqlClient

export const signalKinds = [
  'Ready',
  'Block',
  'Resolution',
  'Complete',
  'Cancel',
  'Stop',
  'Review',
] as const

type Kind = (typeof signalKinds)[number]

type Condition = { readonly task: BoardTaskId; readonly kind: Kind }

export type SignalMutation = {
  readonly actor: ThreadId
  readonly revision: number
  readonly before: ReadonlyArray<BoardTask>
  readonly after: ReadonlyArray<BoardTask>
}

const help = ({ state, lastResolution }: BoardTask): Kind | undefined => {
  switch (state._tag) {
    case 'Blocked':
      return 'Block'
    case 'Completed':
      return 'Complete'
    case 'Cancelled':
      return 'Cancel'
    default:
      return lastResolution && 'Resolution'
  }
}

const conditions = (tasks: ReadonlyArray<BoardTask>) => {
  const review = reviewedTask(tasks)

  const current: ReadonlyArray<Condition> = [
    ...readyBoardTasks(tasks).map((task) => ({ task, kind: 'Ready' as const })),
    ...tasks.flatMap((task) => {
      const kind = help(task)

      return kind ? [{ task: task.id, kind }] : []
    }),
    ...(review ? [{ task: review, kind: 'Review' as const }] : []),
  ]

  return new Map(current.map((condition) => [condition.kind + ':' + condition.task, condition]))
}

export const refreshBoardCauses = Effect.fnUntraced(function* (
  sql: Sql,
  objective: ObjectiveId,
  { before, after, actor, revision }: SignalMutation,
) {
  const old = conditions(before)
  const current = conditions(after)

  const rows = [
    ...old
      .entries()
      .filter(([key]) => !current.has(key))
      .map(([, condition]) => ({ ...condition, active: 0 })),
    ...current
      .entries()
      .filter(([key]) => !old.has(key))
      .map(([, condition]) => ({ ...condition, active: 1 })),
  ].map((condition) => ({ objective, actor, revision, occurrence: 0, ...condition }))

  if (Arr.isArrayNonEmpty(rows)) {
    yield* sql`
      INSERT INTO board_signal_causes ${sql.insert(rows)}
      ON CONFLICT(objective, task, kind) DO UPDATE SET
        actor=excluded.actor, revision=excluded.revision, active=excluded.active
    `
  }

  return rows.some(({ active }) => active === 1)
})
