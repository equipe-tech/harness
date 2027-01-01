import { BoardError } from '@harness/contracts/board'
import type {
  BoardAudience,
  BoardRecover,
  BoardRecovery,
  BoardTask,
  ObjectiveId,
} from '@harness/contracts/board'
import type { ThreadAuthority } from '@harness/thread-runtime/thread-runtime'
import { Effect, Equal } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessObjective, boardAudience } from './board-access.ts'
import { verifySuspendedWork } from './board-execution.ts'
import type { BoardExecution } from './board-execution.ts'
import {
  advanceBoard,
  recordBoardChange,
  recordedBoardChange,
  savedBoardTasks,
  storeTask,
} from './board-journal.ts'
import { proposeTeam } from './board-proposal.ts'

const recoveryTarget = (
  objective: ObjectiveId,
  tasks: ReadonlyArray<BoardTask>,
  { revision, action }: BoardRecover,
) => {
  const task = tasks.find(({ id }) => id === action.task)

  if (task?.state._tag !== 'Suspended' || task.state.attempt !== action.attempt) {
    return Effect.fail(new BoardError({ reason: 'NotOwner' }))
  }

  const { id, title, expected, state } = task
  const { member, run, attempt } = state

  const recovery: BoardRecovery = {
    objective,
    revision,
    task: id,
    attempt,
    member,
    run,
    title,
    expected,
  }

  return Effect.succeed({ task, recovery })
}

const recoveryOperation = (actor: BoardExecution, objective: ObjectiveId, input: BoardRecover) => {
  const decision = actor.recoveries?.findLast(
    ({ proposal, action }) =>
      action === 'Approved' &&
      proposal.recovery?.attempt === input.action.attempt &&
      proposal.recovery.revision === input.revision,
  )

  const command = JSON.stringify(['Recover', { objective, ...input }, decision?.inputId])

  return { command, approval: decision?.proposal }
}

const refused = (actor: BoardExecution, target: BoardRecovery, audience: BoardAudience) =>
  actor.recoveries?.some(
    ({ proposal, action }) =>
      proposal.recovery?.attempt === target.attempt &&
      (action === 'Declined' ||
        (action === 'Revise' &&
          proposal.recovery.revision === target.revision &&
          Equal.equals(proposal.audience, audience))),
  )

export const recoverSuspendedAttempt = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  authority: ThreadAuthority,
  actor: BoardExecution,
  objective: ObjectiveId,
  input: BoardRecover,
) {
  const { origin, paused, revision, goal, criteria } = yield* accessObjective(sql, actor, objective)

  if (origin !== actor.threadId || paused) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  const { command, approval } = recoveryOperation(actor, objective, input)
  const saved = yield* recordedBoardChange(sql, actor, command, false)

  if (saved) {
    return { _tag: 'Opened' as const, receipt: saved }
  }

  if (revision !== input.revision) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  const tasks = yield* savedBoardTasks(sql, objective)
  const { task, recovery } = yield* recoveryTarget(objective, tasks, input)
  const audience = yield* boardAudience(sql, actor)

  if (!audience || refused(actor, recovery, audience)) {
    return yield* new BoardError({ reason: 'Denied' })
  }

  if (!approval || !Equal.equals(approval.audience, audience)) {
    return yield* proposeTeam(sql, actor, { goal, criteria }, audience, undefined, recovery)
  }

  const proposal = { goal, criteria, audience, inputId: actor.inputId, recovery }

  if (!Equal.equals(proposal, approval)) {
    return yield* new BoardError({ reason: 'Changed' })
  }

  yield* verifySuspendedWork(sql, authority, recovery)

  const next = yield* advanceBoard(sql, recovery)

  yield* storeTask(sql, objective, tasks.length, { ...task, state: { _tag: 'Open' } })

  const receipt = yield* recordBoardChange(sql, actor, command, { ...next, task: task.id })

  return { _tag: 'Opened' as const, receipt }
})
