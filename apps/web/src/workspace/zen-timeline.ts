import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'

import { isUserMessage, turnsOf } from './turns.ts'
import { retryText } from './work-summary.ts'

type Notice = {
  readonly sequence: number
  readonly text: string
}

type ZenThread = Pick<ThreadDetail, 'status' | 'coordinator' | 'pendingQuestion' | 'failure'>

const notice = (sequence: number, text: string): Notice => ({ sequence, text })

const stepNotices = (
  step: WorkStep,
  thread: Pick<ZenThread, 'pendingQuestion'>,
): ReadonlyArray<Notice> => {
  if (step._tag === 'WorkerQuestion') {
    return [notice(step.sequence, `A worker asked: ${step.text}`)]
  }

  if (step._tag === 'Retry') {
    return [notice(step.sequence, retryText(step))]
  }

  if (step._tag !== 'Tool') {
    return []
  }

  switch (step.status) {
    case 'Cancelled':
    case 'Interrupted':
    case 'Failed':
      return [notice(step.sequence, `${step.name} ${step.status.toLowerCase()}.`)]
    case 'Waiting':
      return step.kind === 'Question' && thread.pendingQuestion === undefined
        ? [notice(step.sequence, step.target)]
        : []
    default:
      return []
  }
}

export const zenTranscript = (timeline: ReadonlyArray<TimelineEntry>) =>
  timeline.filter(
    (entry) => entry._tag !== 'Message' || entry.final === true || isUserMessage(entry),
  )

export const zenWorkNotices = (
  steps: ReadonlyArray<WorkStep>,
  thread: Pick<ZenThread, 'pendingQuestion'>,
) => steps.flatMap((step) => stepNotices(step, thread))

const zenLatestSequence = (thread: Pick<ThreadDetail, 'timeline' | 'pendingQuestion'>) =>
  Math.max(
    0,
    ...zenTranscript(thread.timeline).flatMap((entry) =>
      entry._tag === 'Work'
        ? zenWorkNotices(entry.steps, thread).map(({ sequence }) => sequence)
        : [entry.sequence],
    ),
  )

const zenRunNotice = (entries: ReadonlyArray<TimelineEntry>, thread: ZenThread) => {
  if (thread.coordinator !== undefined && thread.pendingQuestion !== undefined) {
    const text = thread.pendingQuestion.questions
      .map(({ question, options }) => [question, ...options.map(({ label }) => label)].join(' '))
      .join(' · ')

    return `Waiting for the coordinator: ${text}`
  }

  if (thread.status === 'Failed' && !entries.some((entry) => entry._tag === 'RunStopped')) {
    return thread.failure?.reason === 'RunActivityUnavailable'
      ? 'Could not check whether the run is active.'
      : 'The run stopped before it finished.'
  }

  return undefined
}

type ZenTail = ZenThread & Pick<ThreadDetail, 'timeline'>

export const zenTailNotice = (thread: ZenTail) => {
  const { lead, turns } = turnsOf(zenTranscript(thread.timeline))

  return zenRunNotice(turns.at(-1) ?? lead, thread)
}

export const zenProgress = (thread: ZenTail) => ({
  sequence: zenLatestSequence(thread),
  streamed: 0,
  notice: zenTailNotice(thread) ?? null,
})
