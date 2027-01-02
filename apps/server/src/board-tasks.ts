import { AttemptId, BoardError, BoardTaskId, boardLimits } from '@harness/contracts/board'
import type { BoardAction, BoardDraft, BoardSettlement, BoardTask } from '@harness/contracts/board'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import { quotedJson } from '@harness/contracts/quoted-text'
import { Array as Arr, Effect, Equal, Struct } from 'effect'

type BoardActor = {
  readonly threadId: ThreadId
  readonly runId: RunId
  readonly operation: string
}

type Action<Tag extends BoardAction['_tag']> = Extract<BoardAction, { _tag: Tag }>

type Change = Effect.Effect<Arr.NonEmptyReadonlyArray<BoardTask>, BoardError>

const rejectTaskChange = (reason: BoardError['reason'], task?: BoardTask) =>
  Effect.fail(new BoardError({ reason, ...(task && { task }) }))

const changed = (task: BoardTask): Change => Effect.succeed([task])

const unfinishedNeeds = (tasks: ReadonlyArray<BoardTask>, { needs }: BoardTask) =>
  tasks.filter(({ id, state }) => needs.includes(id) && state._tag !== 'Completed')

const readyForClaim = (tasks: ReadonlyArray<BoardTask>) => (task: BoardTask) =>
  task.state._tag === 'Open' && unfinishedNeeds(tasks, task).length === 0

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

const terms = (task: BoardTask) => ({
  ...Struct.omit(task, ['state', 'version']),
  blocked: task.state._tag === 'Blocked' ? task.state : undefined,
})

export const nextVersion = (task: BoardTask, prior: BoardTask | undefined) =>
  prior && !Equal.equals(terms(task), terms(prior)) ? prior.version + 1 : task.version

const draftTasks = (drafts: Action<'Create'>['tasks'], { operation, threadId }: BoardActor) => {
  const named = Arr.map(drafts, (draft, index) => ({
    draft,
    id: BoardTaskId.make(`task:${operation}:${index}`),
  }))

  const ids = new Map(named.map(({ draft, id }) => [draft.name ?? id, id]))

  const open = (
    { title, expected, needs, guaranteed }: BoardDraft,
    id: BoardTaskId,
  ): BoardTask => ({
    id,
    version: 1,
    author: threadId,
    title,
    expected,
    needs: [...new Set(needs.map((need) => ids.get(need) ?? BoardTaskId.make(need)))],
    ...(guaranteed && { guaranteed }),
    state: { _tag: 'Open' },
  })

  return ids.size === drafts.length
    ? Effect.succeed(Arr.map(named, ({ draft, id }) => open(draft, id)))
    : rejectTaskChange('InvalidInput')
}

const createTasks = Effect.fnUntraced(function* (
  tasks: ReadonlyArray<BoardTask>,
  { tasks: drafts }: Action<'Create'>,
  actor: BoardActor,
) {
  const unfinished = tasks.filter((task) => !isFinished(task)).length

  if (unfinished + drafts.length > boardLimits.tasks) {
    return yield* rejectTaskChange('Limit')
  }

  const created = yield* draftTasks(drafts, actor)
  const planned = [...tasks, ...created]

  for (const task of created) {
    yield* checkNeeds(planned, task)
  }

  const [claimed, ...others] = created.filter((_, index) => drafts[index]?.claim)

  if (!claimed) {
    return created
  }

  if (others.length) {
    return yield* rejectTaskChange('InvalidInput')
  }

  const [held] = yield* claimTask(planned, { _tag: 'Claim', task: claimed.id }, actor)

  return Arr.map(created, (task) => (task.id === held.id ? held : task))
})

const claimable = (
  tasks: ReadonlyArray<BoardTask>,
  id: BoardTaskId | undefined,
  member: ThreadId,
) => {
  const held = tasks.find((task) => heldAttempt(task)?.member === member)

  if (held) {
    return held.id === id ? Effect.succeed(held) : rejectTaskChange('Busy', held)
  }

  const ready = readyForClaim(tasks)
  const task = id === undefined ? tasks.find(ready) : tasks.find((candidate) => candidate.id === id)

  if (!task) {
    return rejectTaskChange(id === undefined ? 'NotReady' : 'NotFound')
  }

  if (ready(task)) {
    return Effect.succeed(task)
  }

  const work = unfinishedNeeds(tasks, task).map(({ title }) => quotedJson(title))

  return Effect.fail(new BoardError({ reason: 'NotReady', work, task }))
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

const checkEditable = (task: BoardTask, version: number, editor?: ThreadId) => {
  if (isFinished(task)) {
    return rejectTaskChange('NotReady', task)
  }

  const owner = heldAttempt(task)?.member

  if (owner && owner !== editor) {
    return rejectTaskChange('NotOwner', task)
  }

  return version === task.version ? Effect.void : rejectTaskChange('Changed', task)
}

const editTask = Effect.fnUntraced(function* (
  tasks: ReadonlyArray<BoardTask>,
  task: BoardTask,
  { title, expected, needs, reason, version }: Action<'Edit'>,
  { threadId }: BoardActor,
) {
  const fields = { ...(title && { title }), ...(expected && { expected }), ...(needs && { needs }) }

  yield* checkEditable(task, version, threadId)

  if (Object.keys(fields).length === 0) {
    return yield* rejectTaskChange('InvalidInput')
  }

  const edited = {
    ...task,
    ...fields,
    lastEdit: { member: threadId, reason },
  }

  return yield* changed(needs ? yield* checkNeeds(tasks, edited) : edited)
})

const settleAttempt = (
  task: BoardTask,
  action: BoardSettlement,
  { threadId }: BoardActor,
): Change => {
  const held = heldAttempt(task)

  if (held?.member !== threadId || held.attempt !== action.attempt) {
    return rejectTaskChange('NotOwner', task)
  }

  if (held._tag === 'Suspended') {
    return rejectTaskChange('Uncertain')
  }

  const { attempt } = held

  switch (action._tag) {
    case 'Block':
      return changed({
        ...task,
        state: { _tag: 'Blocked', reason: action.reason, member: threadId, attempt },
      })
    case 'Release':
      return changed({ ...task, state: { _tag: 'Open' } })
    case 'Complete':
      return changed({
        ...task,
        state: { ...held, _tag: 'Completed', result: action.result, evidence: action.evidence },
      })
  }
}

const resolveTask = (
  task: BoardTask,
  { attempt, resolution }: Action<'Resolve'>,
  { threadId: member }: BoardActor,
): Change => {
  const { state } = task

  if (state._tag !== 'Blocked' || state.attempt !== attempt) {
    return rejectTaskChange(state._tag === 'Blocked' ? 'Changed' : 'NotReady', task)
  }

  return changed({
    ...task,
    lastResolution: { reason: state.reason, member, resolution },
    state: { _tag: 'Open' },
  })
}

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
  { reason, replacedBy, version }: Action<'Cancel'>,
) {
  yield* checkEditable(task, version)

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
    return createTasks(tasks, action, actor)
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
