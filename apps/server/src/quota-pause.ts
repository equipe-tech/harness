import { pendingInput, runAccount } from '@harness/agent-loop/thread-projections'
import { projectPendingQuestion } from '@harness/agent-loop/thread-status'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option } from 'effect'

export const pauseNeutralTags: ReadonlyArray<ThreadEvent['_tag']> = [
  'InputQueued',
  'InputWithdrawn',
  'ThreadRequestProgress',
  'ThreadRequestClosed',
  'ThreadNotificationSkipped',
  'ThreadNoticeQueued',
  'BoardReportDelivered',
  'InheritedHistoryCompacted',
]

export const teamPauseClosings: ReadonlyArray<ThreadEvent['_tag']> = [
  'CommandSessionClosed',
  'CellEnded',
  'CellOutputLost',
]

const lastPause = (events: ReadonlyArray<ThreadEvent>) => {
  const closing = events.findLast(({ _tag }) => !pauseNeutralTags.includes(_tag))

  const last = events.findLast(
    ({ _tag }) => !pauseNeutralTags.includes(_tag) && !teamPauseClosings.includes(_tag),
  )

  return last === closing || (last?._tag === 'RunPaused' && last.teamLimit) ? last : closing
}

export const heldPause = (events: ReadonlyArray<ThreadEvent>) => {
  const pause = lastPause(events)

  if (
    pause?._tag !== 'RunPaused' ||
    pause.reason !== 'UsageLimitReached' ||
    projectPendingQuestion(events, pause.runId) !== undefined
  ) {
    return
  }

  const held = pendingInput(events)

  return held.every(({ sequence, continuation }) => sequence > pause.sequence && !continuation)
    ? { pause, held }
    : undefined
}

export const quotaPause = (events: ReadonlyArray<ThreadEvent>) => {
  const { pause } = heldPause(events) ?? {}
  const account = pause && Option.getOrUndefined(runAccount(events, pause.runId))

  return pause === undefined || account === undefined
    ? undefined
    : {
        account,
        runId: pause.runId,
        stopSequence: pause.sequence,
        ...(pause.teamLimit && { teamLimit: pause.teamLimit }),
      }
}
