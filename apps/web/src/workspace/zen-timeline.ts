import type { ThreadDetail, TimelineEntry, WorkStep } from '@harness/contracts/workspace-rpc'

import { unrecordedStopText } from './run-stop.ts'
import { isWorker } from './thread-summary.ts'
import { retryText } from './work-summary.ts'

type Notice = {
  readonly sequence: number
  readonly text: string
}

type ZenThread = Pick<ThreadDetail, 'coordinator' | 'sideChat' | 'pendingQuestion'>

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
    (entry) =>
      entry._tag !== 'Message' ||
      entry.final === true ||
      entry.report === true ||
      entry.role !== 'Assistant',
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

export const zenTailNotice = (thread: ZenThread) => {
  if (!isWorker(thread) || thread.pendingQuestion === undefined) {
    return undefined
  }

  const text = thread.pendingQuestion.questions
    .map(({ question, options }) => [question, ...options.map(({ label }) => label)].join(' '))
    .join(' · ')

  return `Waiting for the coordinator: ${text}`
}

type ZenTail = ZenThread & Parameters<typeof unrecordedStopText>[0]

export const zenProgress = (thread: ZenTail) => ({
  sequence: zenLatestSequence(thread),
  streamed: 0,
  notice: zenTailNotice(thread) ?? unrecordedStopText(thread) ?? null,
})
