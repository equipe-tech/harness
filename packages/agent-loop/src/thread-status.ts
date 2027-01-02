import type { ParkedBoardWait } from '@harness/contracts/board'
import { ToolCallId } from '@harness/contracts/ids'
import type { RunId, ThreadId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect, HashMap, Option } from 'effect'

import { operationalState } from './history-lineage.ts'
import { runTasksOf } from './operational-state.ts'
import type { ThreadRun } from './operational-state.ts'
import { foldRunTasks, runTaskLists } from './run-tasks.ts'
import type { OpenTask, WorkerCall } from './run-tasks.ts'
import { markedBoardCall, pendingBoardWait, pendingThreadWaits } from './thread-coordination.ts'
import type { ThreadCoordination } from './thread-coordination.ts'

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

const runLifecycleTagSet = new Set<string>(runLifecycleTags)

type RunLifecycleEvent = Extract<ThreadEvent, { _tag: (typeof runLifecycleTags)[number] }>

const isRunLifecycleEvent = (event: ThreadEvent): event is RunLifecycleEvent =>
  runLifecycleTagSet.has(event._tag) && !(event._tag === 'RunCancelled' && event.afterEnd)

const latestRunEvent = (events: ReadonlyArray<ThreadEvent>) => {
  const last = events.findLast(isRunLifecycleEvent)

  if (last?._tag !== 'RunPaused') {
    return last
  }

  const wait = events.findLast(
    (event) => event === last || (markedBoardCall(event) && event.runId === last.runId),
  )

  if (wait?._tag !== 'ToolCallStarted') {
    return last
  }

  const step = events.findLast(
    (event) =>
      event === wait ||
      (event._tag === 'ToolCallFinished' &&
        !event.nested &&
        event.runId === wait.runId &&
        event.toolCallId === wait.toolCallId),
  )

  if (step?._tag === 'ToolCallFinished') {
    return step.outcome._tag === 'Completed' ? step : last
  }

  return wait
}

export const projectThreadRun = (events: ReadonlyArray<ThreadEvent>): ThreadRun => {
  const run = operationalState(events)?.threadRun

  if (run && !(run.runId && run.failure)) {
    return run
  }

  const last = latestRunEvent(events)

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

  const state = operationalState(events)

  const question =
    state === undefined
      ? events.findLast(
          (event) =>
            (event._tag === 'QuestionAsked' || event._tag === 'QuestionAnswered') &&
            event.runId === runId,
        )
      : Option.getOrUndefined(HashMap.get(state.questions, runId))

  return question?._tag === 'QuestionAsked' ? question : undefined
}

export type { DelegatedTask, OpenTask, WorkerCall } from './run-tasks.ts'

export const projectRunTasks = (events: ReadonlyArray<ThreadEvent>, runId: RunId | undefined) => {
  const state = operationalState(events)

  return runTaskLists(state === undefined ? foldRunTasks(events, runId) : runTasksOf(state, runId))
}

export const delegatedWorkers = (events: ReadonlyArray<ThreadEvent>) => {
  const state = operationalState(events)

  if (state && HashMap.isEmpty(state.tasks)) {
    return []
  }

  const workers = new Set<ThreadId>()

  for (const event of events) {
    if (event._tag === 'TaskDelegated') {
      workers.add(event.worker)
    }
  }

  return [...workers]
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

export { latestResponseSequence } from './thread-coordination.ts'

export const waitsForRun = (
  events: ReadonlyArray<ThreadEvent>,
  runId = projectThreadRun(events).runId,
) => pendingThreadWaits(events).filter((wait) => wait.runId === runId)

export const runIsObserved = (
  events: ReadonlyArray<ThreadEvent>,
  live: boolean | null,
  run = projectThreadRun(events),
) =>
  live === true ||
  (run.runId !== undefined &&
    run.failure === undefined &&
    projectPendingQuestion(events, run.runId) === undefined &&
    (projectPendingCalls(events, run.runId).length > 0 ||
      waitsForRun(events, run.runId).length > 0))

type ThreadStatus = Pick<
  ThreadDetail,
  'status' | 'waitingFor' | 'boardWait' | 'runId' | 'runStartedAt' | 'failure' | 'pendingQuestion'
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
  const cause = latestRunEvent(events)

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
            ...(cause._tag === 'RunPaused' && cause.teamLimit && { teamLimit: cause.teamLimit }),
          },
  }
}

const queuedAfter = (events: ReadonlyArray<ThreadEvent>, sequence: number) =>
  events.some((event) => event._tag === 'InputQueued' && !event.origin && event.sequence > sequence)

const threadStop = (events: ReadonlyArray<ThreadEvent>) => {
  const last = events.findLast(({ _tag }) => runLifecycleTagSet.has(_tag))

  return last?._tag === 'RunCancelled' && last.afterEnd ? last : undefined
}

export const projectStopSequence = (
  events: ReadonlyArray<ThreadEvent>,
  status: Pick<ThreadStatus, 'status' | 'failure'>,
): Pick<ThreadDetail, 'stopSequence'> => {
  const last = latestRunEvent(events)
  const cancelled = last?._tag === 'RunCancelled' && status.status !== 'Running'

  if (last && (cancelled || continuableStatus(status)) && !queuedAfter(events, last.sequence)) {
    return { stopSequence: last.sequence }
  }

  const stop = threadStop(events)

  return stop && !queuedAfter(events, stop.sequence) ? { stopSequence: stop.sequence } : {}
}

export const settledThreadStatus = (
  completedSequence: number | null,
  readSequence: number,
  runStartedAt: number | null,
  waitingFor?: ThreadStatus['waitingFor'] | null,
): ThreadStatus => {
  if (waitingFor) {
    return { status: 'Running', alert: null, runStartedAt, waitingFor }
  }

  return completedSequence === null
    ? { status: 'Idle', alert: null, runStartedAt }
    : {
        status: completedSequence > readSequence ? 'Done' : 'Idle',
        alert: { kind: 'Done', sequence: completedSequence },
        runStartedAt,
      }
}

const teamPrefix = 'harness:team:'

export const teamQuestionId = (threadId: ThreadId, sequence: number) =>
  ToolCallId.make(`${teamPrefix}${sequence}:${threadId}`)

export const ordinaryQuestionId = (id: ToolCallId) =>
  id.startsWith(teamPrefix) ? ToolCallId.make(`${teamPrefix}ask:${id}`) : id

export const teamQuestionAction = (questions: PendingQuestion['questions'], enabled: boolean) =>
  enabled && questions.length === 1 && questions[0]?.preview ? 'Confirm' : 'DismissOnly'

export type TeamPlanning = ThreadCoordination['Service']['allowed'] | undefined

export const liveTeamQuestionAction = (
  threadId: ThreadId,
  { questions }: Pick<PendingQuestion, 'questions'>,
  planning: TeamPlanning,
) =>
  planning
    ? Effect.map(planning(threadId), (access) => teamQuestionAction(questions, access !== false))
    : Effect.succeed('DismissOnly' as const)

const publicQuestion = (
  { runId, toolCallId, questions, team, sequence }: PendingQuestion,
  threadId: ThreadId | undefined,
): Pick<ThreadStatus, 'pendingQuestion'> => {
  if (!team) {
    return { pendingQuestion: { runId, toolCallId: ordinaryQuestionId(toolCallId), questions } }
  }

  if (threadId === undefined) {
    return {}
  }

  return {
    pendingQuestion: {
      runId,
      toolCallId: teamQuestionId(threadId, sequence),
      questions,
      team: 'DismissOnly',
    },
  }
}

const boardWaitTexts = {
  Ready: 'for a ready task',
  Help: 'for a task that needs help',
  Review: 'for the guaranteed tasks',
}

const boardWaitText = ({ until, title }: ParkedBoardWait) => {
  if (title === undefined) {
    return boardWaitTexts[until]
  }

  return until === 'Ready' ? `to start ${title}` : `for ${title}`
}

const runningStatus = (
  events: ReadonlyArray<ThreadEvent>,
  live: boolean | null,
  run: ThreadRun,
): Pick<ThreadStatus, 'status' | 'alert' | 'boardWait'> | undefined => {
  const pending = pendingBoardWait(events)
  const wait = !run.failure && pending?.runId === run.runId ? pending?.boardWait : undefined

  if (wait) {
    return { status: 'Running', alert: null, boardWait: boardWaitText(wait) }
  }

  return runIsObserved(events, live, run) ? { status: 'Running', alert: null } : undefined
}

export const projectThreadStatus = (
  events: ReadonlyArray<ThreadEvent>,
  readSequence: number,
  live: boolean | null,
  waitingFor?: ThreadStatus['waitingFor'] | null,
  threadId?: ThreadId,
): ThreadStatus => {
  const run = projectThreadRun(events)
  const { runId, lastRunId, completedSequence, failure } = run

  const runStartedAt =
    events.find((event) => event._tag === 'InputAccepted' && event.runId === lastRunId)
      ?.recordedAt ?? null

  if (runId !== undefined) {
    const pending = projectPendingQuestion(events, runId)

    if (pending !== undefined) {
      return {
        status: 'Waiting',
        alert: { kind: 'Waiting', sequence: pending.sequence, count: pending.questions.length },
        runId,
        runStartedAt,
        ...publicQuestion(pending, threadId),
      }
    }

    const running = runningStatus(events, live, run)

    if (running) {
      return { ...running, runId, runStartedAt }
    }

    return {
      ...failedStatus(events, runStartedAt, failure ?? unobservedRunFailure(live)),
      runId,
    }
  }

  if (failure !== undefined && !waitingFor) {
    return failedStatus(events, runStartedAt, failure)
  }

  return settledThreadStatus(completedSequence ?? null, readSequence, runStartedAt, waitingFor)
}

export const readThreadStatus = Effect.fnUntraced(function* (
  threadId: ThreadId,
  events: ReadonlyArray<ThreadEvent>,
  planning: TeamPlanning,
  readSequence: number,
  live: boolean | null,
  waitingFor?: ThreadStatus['waitingFor'] | null,
): Effect.fn.Return<ThreadStatus> {
  const status = projectThreadStatus(events, readSequence, live, waitingFor, threadId)
  const question = status.pendingQuestion

  if (!question?.team) {
    return status
  }

  const team = yield* liveTeamQuestionAction(threadId, question, planning)

  return { ...status, pendingQuestion: { ...question, team } }
})
