import { AttemptId, BoardError, BoardTaskId, boardLimits } from '@harness/contracts/board'
import type { BoardAction, BoardTask } from '@harness/contracts/board'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { Effect } from 'effect'

type BoardActor = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly operation: string
}

type Action<Tag extends BoardAction['_tag']> = Extract<BoardAction, { _tag: Tag }>

type Change = Effect.Effect<readonly [BoardTask, ...Array<BoardTask>], BoardError>

const rejectTaskChange = (reason: BoardError['reason']) => Effect.fail(new BoardError({ reason }))

const changed = (task: BoardTask): Change => Effect.succeed([task])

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

export const isFinished = ({ state }: BoardTask) =>
  state._tag === 'Completed' || state._tag === 'Cancelled'

export const reviewedTask = (tasks: ReadonlyArray<BoardTask>) => {
  const counted = tasks.filter(({ guaranteed }) => guaranteed)

  return counted.every(isFinished)
    ? counted.find(({ state }) => state._tag === 'Completed')?.id
    : undefined
}

const checkNeeds = (tasks: ReadonlyArray<BoardTask>, task: BoardTask) => {
  const known = new Map(tasks.map((entry) => [entry.id, entry]))

  known.set(task.id, task)

  const reachable = new Set(task.needs)

  for (const id of reachable) {
    const entry = known.get(id)

    if (id === task.id || !entry || entry.state._tag === 'Cancelled') {
      return rejectTaskChange('InvalidDependency')
    }

    for (const prerequisite of entry.needs) {
      reachable.add(prerequisite)
    }
  }

  return Effect.succeed(task)
}

export const heldAttempt = ({ state }: BoardTask) =>
  state._tag === 'Claimed' || state._tag === 'Suspended' ? state : undefined

const createTask = (
  tasks: ReadonlyArray<BoardTask>,
  { title, expected, needs, guaranteed }: Action<'Create'>,
  actor: BoardActor,
): Change => {
  if (tasks.filter((task) => !isFinished(task)).length >= boardLimits.tasks) {
    return rejectTaskChange('Limit')
  }

  return Effect.flatMap(
    checkNeeds(tasks, {
      id: BoardTaskId.make('task:' + actor.operation),
      author: actor.threadId,
      title,
      expected,
      needs,
      ...(guaranteed && { guaranteed }),
      state: { _tag: 'Open' },
    }),
    changed,
  )
}

const claimable = (
  tasks: ReadonlyArray<BoardTask>,
  id: BoardTaskId | undefined,
  member: ThreadId,
) => {
  const held = tasks.find((task) => heldAttempt(task)?.member === member)

  if (held) {
    return held.id === id ? Effect.succeed(held) : rejectTaskChange('Busy')
  }

  const ready = readyForClaim(tasks)
  const task = id === undefined ? tasks.find(ready) : tasks.find((candidate) => candidate.id === id)

  if (!task) {
    return rejectTaskChange(id === undefined ? 'NotReady' : 'NotFound')
  }

  return ready(task) ? Effect.succeed(task) : rejectTaskChange('NotReady')
}

const claimTask = (
  tasks: ReadonlyArray<BoardTask>,
  { task: id }: Action<'Claim'>,
  { threadId: member, runId: run, operation }: BoardActor,
): Change =>
  Effect.flatMap(claimable(tasks, id, member), (task) =>
    changed({
      ...task,
      state: { _tag: 'Claimed', attempt: AttemptId.make('attempt:' + operation), member, run },
    }),
  )

const editTask = (
  tasks: ReadonlyArray<BoardTask>,
  task: BoardTask,
  { title, expected, needs, reason }: Action<'Edit'>,
  { threadId }: BoardActor,
): Change => {
  const fields = { ...(title && { title }), ...(expected && { expected }), ...(needs && { needs }) }
  const owner = heldAttempt(task)?.member

  if (isFinished(task)) {
    return rejectTaskChange('NotReady')
  }

  if (owner && owner !== threadId) {
    return rejectTaskChange('NotOwner')
  }

  if (Object.keys(fields).length === 0) {
    return rejectTaskChange('InvalidInput')
  }

  const edited = {
    ...task,
    ...fields,
    lastEdit: { member: threadId, reason },
  }

  return Effect.flatMap(needs ? checkNeeds(tasks, edited) : Effect.succeed(edited), changed)
}

const settleAttempt = (
  task: BoardTask,
  action: Extract<BoardAction, { attempt: AttemptId }>,
  { threadId }: BoardActor,
): Change => {
  const { state } = task

  if (
    heldAttempt(task)?.member !== threadId ||
    !('attempt' in state) ||
    state.attempt !== action.attempt
  ) {
    return rejectTaskChange('NotOwner')
  }

  if (state._tag === 'Suspended') {
    return rejectTaskChange('Uncertain')
  }

  switch (action._tag) {
    case 'Block':
      return changed({
        ...task,
        state: { _tag: 'Blocked', reason: action.reason, member: threadId },
      })
    case 'Release':
      return changed({ ...task, state: { _tag: 'Open' } })
    case 'Complete':
      return changed({
        ...task,
        state: { ...state, _tag: 'Completed', result: action.result, evidence: action.evidence },
      })
  }
}

const resolveTask = (
  task: BoardTask,
  { resolution }: Action<'Resolve'>,
  { threadId: member }: BoardActor,
): Change =>
  task.state._tag === 'Blocked'
    ? changed({
        ...task,
        lastResolution: { reason: task.state.reason, member, resolution },
        state: { _tag: 'Open' },
      })
    : rejectTaskChange('NotReady')

const inheritGuarantee = (
  tasks: ReadonlyArray<BoardTask>,
  { guaranteed }: BoardTask,
  replacements: ReadonlyArray<BoardTaskId>,
) =>
  guaranteed
    ? tasks.flatMap((task) =>
        replacements.includes(task.id) && !task.guaranteed ? [{ ...task, guaranteed }] : [],
      )
    : []

const cancelTask = Effect.fnUntraced(function* (
  tasks: ReadonlyArray<BoardTask>,
  task: BoardTask,
  { reason, replacedBy }: Action<'Cancel'>,
) {
  if (heldAttempt(task)) {
    return yield* rejectTaskChange('NotOwner')
  }

  if (isFinished(task)) {
    return yield* rejectTaskChange('NotReady')
  }

  const dependents = tasks.filter((entry) => !isFinished(entry) && entry.needs.includes(task.id))

  if (dependents.length && !replacedBy) {
    return yield* rejectTaskChange('HasDependents')
  }

  const cancelled: BoardTask = { ...task, state: { _tag: 'Cancelled', reason } }
  const replacements = replacedBy ?? []
  const updated = new Map(tasks.map((entry) => [entry.id, entry]))

  updated.set(task.id, cancelled)

  yield* checkNeeds([...updated.values()], {
    ...cancelled,
    id: BoardTaskId.make('replacement'),
    needs: replacements,
  })

  const counted = inheritGuarantee(tasks, task, replacements)

  for (const entry of counted) {
    updated.set(entry.id, entry)
  }

  const moved = dependents.map(({ id, needs }) => {
    const entry = updated.get(id) ?? task
    const kept = needs.filter((need) => need !== task.id)
    const next = { ...entry, needs: [...new Set([...kept, ...replacements])] }

    updated.set(id, next)

    return next
  })

  for (const entry of moved) {
    yield* checkNeeds([...updated.values()], entry)
  }

  const others = new Map([...counted, ...moved].map((entry) => [entry.id, entry]))

  return [cancelled, ...others.values()] as const
})

export const changeBoardTask = (
  tasks: ReadonlyArray<BoardTask>,
  action: BoardAction,
  actor: BoardActor,
): Change => {
  if (action._tag === 'Create') {
    return createTask(tasks, action, actor)
  }

  if (action._tag === 'Claim') {
    return claimTask(tasks, action, actor)
  }

  const task = tasks.find(({ id }) => id === action.task)

  if (!task) {
    return rejectTaskChange('NotFound')
  }

  switch (action._tag) {
    case 'Edit':
      return editTask(tasks, task, action, actor)
    case 'Resolve':
      return resolveTask(task, action, actor)
    case 'Cancel':
      return cancelTask(tasks, task, action)
    default:
      return settleAttempt(task, action, actor)
  }
}
