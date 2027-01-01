import { AttemptId, BoardError, BoardTaskId, boardLimits } from '@harness/contracts/board'
import type { BoardAction, BoardTask } from '@harness/contracts/board'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

type BoardActor = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly operation: string
  readonly directedByUser: boolean
  readonly busy: boolean
}

const rejectTaskChange = (reason: BoardError['reason']) => Effect.fail(new BoardError({ reason }))

const readyForClaim = (tasks: ReadonlyArray<BoardTask>) => {
  const completed = new Set(
    tasks.flatMap(({ state, id }) => (state._tag === 'Completed' ? [id] : [])),
  )

  return ({ state, needs }: BoardTask) =>
    state._tag === 'Open' && needs.every((id) => completed.has(id))
}

export const readyBoardTasks = (tasks: ReadonlyArray<BoardTask>): ReadonlyArray<BoardTaskId> =>
  tasks
    .values()
    .filter(readyForClaim(tasks))
    .map(({ id }) => id)
    .toArray()

const canReplan = (state: BoardTask['state']) => state._tag === 'Open' || state._tag === 'Blocked'

const planTask = (tasks: ReadonlyArray<BoardTask>, task: BoardTask) => {
  if (!canReplan(task.state)) {
    return rejectTaskChange('NotReady')
  }

  const dependencies = new Map(tasks.map(({ id, needs }) => [id, needs]))
  const reachable = new Set(task.needs)

  for (const id of reachable) {
    const needs = dependencies.get(id)

    if (id === task.id || needs === undefined) {
      return rejectTaskChange('InvalidDependency')
    }

    for (const prerequisite of needs) {
      reachable.add(prerequisite)
    }
  }

  return Effect.succeed(task)
}

const holdsAttempt = (state: BoardTask['state']) =>
  state._tag === 'Claimed' || state._tag === 'Suspended'

const claimBoardTask = (
  tasks: ReadonlyArray<BoardTask>,
  id: BoardTaskId | undefined,
  actor: BoardActor,
) => {
  if (
    actor.busy ||
    tasks.some(({ state }) => holdsAttempt(state) && state.member === actor.threadId)
  ) {
    return rejectTaskChange('Busy')
  }

  const ready = readyForClaim(tasks)
  const task = id === undefined ? tasks.find(ready) : tasks.find((candidate) => candidate.id === id)

  if (!task) {
    return rejectTaskChange(id === undefined ? 'NotReady' : 'NotFound')
  }

  if (!ready(task)) {
    return rejectTaskChange('NotReady')
  }

  return Effect.succeed<BoardTask>({
    ...task,
    state: {
      _tag: 'Claimed',
      attempt: AttemptId.make('attempt:' + actor.operation),
      member: actor.threadId,
      run: actor.runId,
    },
  })
}

const settleAttempt = (
  task: BoardTask,
  action: Extract<BoardAction, { attempt: AttemptId }>,
  actor: BoardActor,
) => {
  const { state } = task

  if (
    state._tag !== 'Claimed' ||
    state.member !== actor.threadId ||
    state.run !== actor.runId ||
    state.attempt !== action.attempt
  ) {
    return rejectTaskChange('NotOwner')
  }

  switch (action._tag) {
    case 'Block':
      return Effect.succeed<BoardTask>({
        ...task,
        state: { _tag: 'Blocked', reason: action.reason, member: actor.threadId },
      })
    case 'Release':
      return Effect.succeed<BoardTask>({ ...task, state: { _tag: 'Open' } })
    case 'Complete':
      return Effect.succeed<BoardTask>({
        ...task,
        state: { ...state, _tag: 'Completed', result: action.result, evidence: action.evidence },
      })
  }
}

const cancelBoardTask = (task: BoardTask, reason: string, actor: BoardActor) => {
  if (!actor.directedByUser) {
    return rejectTaskChange('Denied')
  }

  if (holdsAttempt(task.state)) {
    return rejectTaskChange('Busy')
  }

  if (!canReplan(task.state)) {
    return rejectTaskChange('NotReady')
  }

  return Effect.succeed<BoardTask>({ ...task, state: { _tag: 'Cancelled', reason } })
}

export const changeBoardTask = (
  tasks: ReadonlyArray<BoardTask>,
  action: BoardAction,
  actor: BoardActor,
): Effect.Effect<BoardTask, BoardError> => {
  if (action._tag === 'Create') {
    if (tasks.length >= boardLimits.tasks) {
      return rejectTaskChange('Limit')
    }

    return planTask(tasks, {
      id: BoardTaskId.make('task:' + actor.operation),
      author: actor.threadId,
      title: action.title,
      expected: action.expected,
      needs: action.needs,
      state: { _tag: 'Open' },
    })
  }

  if (action._tag === 'Claim') {
    return claimBoardTask(tasks, action.task, actor)
  }

  const task = tasks.find(({ id }) => id === action.task)

  if (!task) {
    return rejectTaskChange('NotFound')
  }

  switch (action._tag) {
    case 'Link':
      return planTask(tasks, { ...task, needs: action.needs })
    case 'Resolve':
      return task.state._tag === 'Blocked'
        ? Effect.succeed<BoardTask>({
            ...task,
            lastResolution: {
              reason: task.state.reason,
              member: actor.threadId,
              resolution: action.resolution,
            },
            state: { _tag: 'Open' },
          })
        : rejectTaskChange('NotReady')
    case 'Cancel':
      return cancelBoardTask(task, action.reason, actor)
    default:
      return settleAttempt(task, action, actor)
  }
}
