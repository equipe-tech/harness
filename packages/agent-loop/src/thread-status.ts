import type { RunId } from '@harness/contracts/ids'
import type { RunFailure, ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'

export const runLifecycleTags = [
  'InputAccepted',
  'QuestionAsked',
  'QuestionAnswered',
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

type ThreadStatus = Pick<
  ThreadDetail,
  'status' | 'runId' | 'runStartedAt' | 'failure' | 'pendingQuestion'
>

const unobservedRunFailure = (live: false | null): NonNullable<ThreadStatus['failure']> =>
  live === null
    ? {
        reason: 'RunActivityUnavailable',
        message: 'Could not check whether the run is still active.',
      }
    : { reason: 'RunInterrupted', message: 'The run stopped before it finished.' }

export const projectThreadStatus = (
  events: ReadonlyArray<ThreadEvent>,
  readSequence: number,
  live: boolean | null,
): ThreadStatus => {
  const { runId, lastRunId, completedSequence, failure } = projectThreadRun(events)

  const runStartedAt =
    events.find((event) => event._tag === 'InputAccepted' && event.runId === lastRunId)
      ?.recordedAt ?? null

  if (runId !== undefined) {
    const pending = projectPendingQuestion(events, runId)

    if (pending !== undefined) {
      const { toolCallId, question, options } = pending

      return {
        status: 'Waiting',
        runId,
        runStartedAt,
        pendingQuestion: { runId, toolCallId, question, options },
      }
    }

    if (live === true) {
      return { status: 'Running', runId, runStartedAt }
    }

    return {
      status: 'Failed',
      runId,
      runStartedAt,
      failure: failure ?? unobservedRunFailure(live),
    }
  }

  if (failure !== undefined) {
    return { status: 'Failed', runStartedAt, failure }
  }

  return {
    status: completedSequence !== undefined && completedSequence > readSequence ? 'Done' : 'Idle',
    runStartedAt,
  }
}
