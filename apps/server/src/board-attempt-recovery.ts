import { pendingBoardWait } from '@harness/agent-loop/thread-coordination'
import {
  projectPendingQuestion,
  projectThreadRun,
  runIsObserved,
} from '@harness/agent-loop/thread-status'
import { readSavedHistory } from '@harness/agent-loop/thread-store'
import { BoardError } from '@harness/contracts/board'
import type { BoardProposal, BoardRecover, BoardTask } from '@harness/contracts/board'
import type { ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect, Equal } from 'effect'
import type { SqlClient } from 'effect/sql'

import { accessBoard, boardFailure } from './board-access.ts'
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
import { boardWork } from './board-settlement.ts'
import type { BoardActivity } from './board-settlement.ts'
import { heldAttempt } from './board-tasks.ts'

type Sql = SqlClient.SqlClient

const interruptedRun = (events: ReadonlyArray<ThreadEvent>) =>
  projectThreadRun(events).runId !== undefined &&
  !projectPendingQuestion(events) &&
  !pendingBoardWait(events) &&
  !runIsObserved(events, false)

const stoppedOwner = Effect.fnUntraced(function* (
  sql: Sql,
  activity: BoardActivity,
  { id }: BoardTask,
  member: ThreadId,
) {
  const [row] = yield* sql<{
    readonly since: number
    readonly stopped: number
    readonly present: number
  }>`
    SELECT since, EXISTS (SELECT 1 FROM board_stopped_tasks WHERE task = id) AS stopped,
      EXISTS (SELECT 1 FROM threads WHERE threads.id = owner) AS present
    FROM board_tasks WHERE id = ${id}
  `

  if (!row) {
    return yield* boardFailure('NotFound')
  }

  if (!row.present) {
    return ['the thread of the owner was deleted, so its work cannot be checked']
  }

  const events = yield* readSavedHistory(sql)(member)
  const interrupted = !row.stopped && interruptedRun(events)

  if (activity.running.has(member) || !(row.stopped || interrupted)) {
    return yield* boardFailure('Busy')
  }

  const { open, uncertain } = yield* boardWork(sql, activity, {
    threadId: member,
    events,
    since: row.since,
  })

  if (open.length) {
    return yield* new BoardError({ reason: 'Busy', work: open })
  }

  return interrupted ? ['a run that stopped when the server did', ...uncertain] : uncertain
})

const recoveryDecision = ({ decisions }: BoardExecution, proposal: BoardProposal) =>
  decisions.findLast((decision) => Equal.equals(decision.proposal, proposal))?.action

export const recoverTask = Effect.fnUntraced(function* (
  sql: Sql,
  activity: BoardActivity,
  actor: BoardExecution,
  input: BoardRecover,
) {
  const { objective, revision } = yield* accessBoard(sql, actor)

  if (!actor.mayCoordinate) {
    return yield* boardFailure('Denied')
  }

  const command = JSON.stringify(['Recover', input])
  const saved = yield* recordedBoardChange(sql, actor, command)

  if (saved) {
    return { _tag: 'Opened' as const, receipt: saved }
  }

  if (revision !== input.revision) {
    return yield* boardFailure('Changed')
  }

  const { attempt } = input.action
  const tasks = yield* savedBoardTasks(sql, objective)
  const task = tasks.find(({ id }) => id === input.action.task)
  const held = task && heldAttempt(task)

  if (!held || held.attempt !== attempt || held.member === actor.threadId) {
    return yield* boardFailure('NotOwner')
  }

  const { id, title, expected } = task
  const { member } = held
  const uncertain = yield* stoppedOwner(sql, activity, task, member)

  const proposal: BoardProposal = {
    _tag: 'Recover',
    task: id,
    attempt,
    member,
    title,
    expected,
    uncertain,
  }

  const decision = recoveryDecision(actor, proposal)

  if (decision === 'Declined') {
    return yield* boardFailure('Denied')
  }

  if (decision !== 'Approved') {
    return yield* proposeTeam(sql, actor, proposal)
  }

  yield* checkBoardBudget(sql, actor)

  const receipt = { ...(yield* advanceBoard(sql, { objective, revision })), task: id }

  yield* storeTasks(sql, actor, receipt, tasks, [{ ...task, state: { _tag: 'Open' } }])

  return {
    _tag: 'Opened' as const,
    receipt: yield* recordBoardChange(sql, actor, command, receipt),
  }
})
