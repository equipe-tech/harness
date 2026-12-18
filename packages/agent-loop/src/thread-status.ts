import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

export const runLifecycleTags = [
  'InputAccepted',
  'QuestionAsked',
  'QuestionAnswered',
  'TaskDelegated',
  'WorkerMessaged',
  'TaskAsked',
  'TaskFinished',
  'RunPaused',
  'RunCancelled',
  'RunEnded',
] as const

type RunLifecycleEvent = Extract<ThreadEvent, { _tag: (typeof runLifecycleTags)[number] }>

const isRunLifecycleEvent = (event: ThreadEvent): event is RunLifecycleEvent =>
  runLifecycleTags.some((tag) => event._tag === tag)

type ThreadRun = {
  readonly runId?: RunId
  readonly lastRunId?: RunId
  readonly completedSequence?: number
  readonly failure?: RunFailure
}

export const projectThreadRun = (events: ReadonlyArray<ThreadEvent>): ThreadRun => {
  const last = events.findLast(isRunLifecycleEvent)

  if (last === undefined) {
    return {}
  }

  const lastRunId = last.runId

  switch (last._tag) {
    case 'RunPaused':
      return {
        runId: lastRunId,
        lastRunId,
        failure: { reason: last.reason, message: last.message },
      }
    case 'RunEnded':
      return last.failure === undefined
        ? { lastRunId, completedSequence: last.sequence }
        : { lastRunId, failure: last.failure }
    case 'RunCancelled':
      return { lastRunId }
    default:
      return { runId: lastRunId, lastRunId }
  }
}

export type PendingQuestion = Extract<ThreadEvent, { _tag: 'QuestionAsked' }>

export const projectPendingQuestion = (
  events: ReadonlyArray<ThreadEvent>,
  runId = projectThreadRun(events).runId,
): PendingQuestion | undefined => {
  if (runId === undefined) {
    return undefined
  }

  const question = events.findLast(
    (event) =>
      (event._tag === 'QuestionAsked' || event._tag === 'QuestionAnswered') &&
      event.runId === runId,
  )

  return question?._tag === 'QuestionAsked' ? question : undefined
}

export type DelegatedTask = Extract<ThreadEvent, { _tag: 'TaskDelegated' }>

export const delegatedWorkers = (events: ReadonlyArray<ThreadEvent>) => [
  ...new Set(events.flatMap((event) => (event._tag === 'TaskDelegated' ? [event.worker] : []))),
]

export type WorkerCall = Extract<ThreadEvent, { _tag: 'TaskDelegated' | 'WorkerMessaged' }>

export type OpenTask = {
  readonly task: DelegatedTask
  readonly calls: ReadonlyArray<WorkerCall>
  readonly pending: WorkerCall | undefined
}

type ClosedTask = OpenTask & { readonly closedAt: number }

type TaskEvent = Extract<
  ThreadEvent,
  { _tag: 'TaskDelegated' | 'WorkerMessaged' | 'TaskAsked' | 'TaskFinished' }
>

export const isTaskEvent = (event: ThreadEvent): event is TaskEvent =>
  event._tag === 'TaskDelegated' ||
  event._tag === 'WorkerMessaged' ||
  event._tag === 'TaskAsked' ||
  event._tag === 'TaskFinished'

const advanceTask = (
  open: ReadonlyMap<ToolCallId, OpenTask>,
  event: Exclude<TaskEvent, { _tag: 'TaskFinished' }>,
): OpenTask | undefined => {
  if (event._tag === 'TaskDelegated') {
    return { task: event, calls: [event], pending: event }
  }

  if (event._tag === 'TaskAsked') {
    const asked = open.get(event.toolCallId)

    return asked && { ...asked, pending: undefined }
  }

  const messaged = Array.from(open.values()).find(({ task }) => task.worker === event.worker)

  return messaged && { ...messaged, calls: [...messaged.calls, event], pending: event }
}

export const projectRunTasks = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) => {
  const open = new Map<ToolCallId, OpenTask>()
  const closed: Array<ClosedTask> = []

  for (const [index, event] of events.entries()) {
    if (!isTaskEvent(event) || event.runId !== runId) {
      continue
    }

    const task =
      event._tag === 'TaskFinished' ? open.get(event.toolCallId) : advanceTask(open, event)

    if (task === undefined) {
      continue
    }

    if (event._tag === 'TaskFinished') {
      closed.push({ ...task, closedAt: index })

      open.delete(event.toolCallId)
    } else {
      open.set(task.task.toolCallId, task)
    }
  }

  return { open: Array.from(open.values()), closed }
}

export const projectOpenTasks = (
  events: ReadonlyArray<ThreadEvent>,
  runId = projectThreadRun(events).runId,
): ReadonlyArray<OpenTask> => projectRunTasks(events, runId).open

export const projectPendingCalls = (
  events: ReadonlyArray<ThreadEvent>,
  runId = projectThreadRun(events).runId,
): ReadonlyArray<WorkerCall> =>
  projectOpenTasks(events, runId).flatMap(({ pending }) => (pending ? [pending] : []))

export const latestResponseSequence = (events: ReadonlyArray<ThreadEvent>, runId: RunId) =>
  events.findLast(
    (event) =>
      (event._tag === 'ResponseEnded' || event._tag === 'ItemCompleted') && event.runId === runId,
  )?.sequence ?? 0

export const runIsObserved = (
  events: ReadonlyArray<ThreadEvent>,
  live: boolean | null,
  run = projectThreadRun(events),
) =>
  live === true ||
  (run.runId !== undefined &&
    run.failure === undefined &&
    projectPendingQuestion(events, run.runId) === undefined &&
    projectPendingCalls(events, run.runId).length > 0)

type ThreadStatus = Pick<
  ThreadDetail,
  'status' | 'runId' | 'runStartedAt' | 'failure' | 'pendingQuestion'
> &
  Required<Pick<ThreadDetail, 'alert'>>

const unobservedRunFailure = (live: boolean | null): NonNullable<ThreadStatus['failure']> =>
  live === null
    ? {
        reason: 'RunActivityUnavailable',
        message: 'Could not check whether the run is still active.',
      }
    : { reason: 'RunInterrupted', message: 'The run stopped before it finished.' }

const continuableStatus = ({ status, failure }: Pick<ThreadStatus, 'status' | 'failure'>) =>
  status === 'Failed' && failure?.reason !== 'RunActivityUnavailable'

const failedStatus = (
  events: ReadonlyArray<ThreadEvent>,
  runStartedAt: number | null,
  failure: NonNullable<ThreadStatus['failure']>,
): ThreadStatus => {
  const cause = events.findLast(isRunLifecycleEvent)

  return {
    status: 'Failed',
    runStartedAt,
    failure,
    alert:
      cause === undefined
        ? null
        : {
            kind: 'Failed',
            sequence: cause.sequence,
            reason: failure.reason,
            paused: cause._tag === 'RunPaused',
          },
  }
}

export const projectStopSequence = (
  events: ReadonlyArray<ThreadEvent>,
  status: Pick<ThreadStatus, 'status' | 'failure'>,
): Pick<ThreadDetail, 'stopSequence'> => {
  const last = events.findLast(isRunLifecycleEvent)

  if (
    last === undefined ||
    events.some((event) => event._tag === 'InputQueued' && event.sequence > last.sequence)
  ) {
    return {}
  }

  const cancelled = last._tag === 'RunCancelled' && status.status !== 'Running'

  return cancelled || continuableStatus(status) ? { stopSequence: last.sequence } : {}
}

export const settledThreadStatus = (
  completedSequence: number | null,
  readSequence: number,
  runStartedAt: number | null,
): ThreadStatus => ({
  status: completedSequence !== null && completedSequence > readSequence ? 'Done' : 'Idle',
  alert: completedSequence === null ? null : { kind: 'Done', sequence: completedSequence },
  runStartedAt,
})

export const projectThreadStatus = (
  events: ReadonlyArray<ThreadEvent>,
  readSequence: number,
  live: boolean | null,
): ThreadStatus => {
  const run = projectThreadRun(events)
  const { runId, lastRunId, completedSequence, failure } = run

  const runStartedAt =
    events.find((event) => event._tag === 'InputAccepted' && event.runId === lastRunId)
      ?.recordedAt ?? null

  if (runId !== undefined) {
    const pending = projectPendingQuestion(events, runId)

    if (pending !== undefined) {
      const { toolCallId, questions } = pending

      return {
        status: 'Waiting',
        alert: { kind: 'Waiting', sequence: pending.sequence, count: questions.length },
        runId,
        runStartedAt,
        pendingQuestion: { runId, toolCallId, questions },
      }
    }

    if (runIsObserved(events, live, run)) {
      return { status: 'Running', alert: null, runId, runStartedAt }
    }

    return {
      ...failedStatus(events, runStartedAt, failure ?? unobservedRunFailure(live)),
      runId,
    }
  }

  if (failure !== undefined) {
    return failedStatus(events, runStartedAt, failure)
  }

  return settledThreadStatus(completedSequence ?? null, readSequence, runStartedAt)
}
