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

export const teamPauseNeutralTags: ReadonlyArray<ThreadEvent['_tag']> = [
  ...pauseNeutralTags,
  'CommandSessionClosed',
  'CellEnded',
  'CellOutputLost',
]

const runsInCell = (event: ThreadEvent) => 'nested' in event && event.nested !== undefined

const lastPause = (events: ReadonlyArray<ThreadEvent>) => {
  const last = events.findLast(
    (event) => !teamPauseNeutralTags.includes(event._tag) && !runsInCell(event),
  )

  return last?._tag === 'RunPaused' && last.teamLimit
    ? last
    : events.findLast(({ _tag }) => !pauseNeutralTags.includes(_tag))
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
