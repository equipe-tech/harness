import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

type RunStopped = Extract<TimelineEntry, { _tag: 'RunStopped' }>

export const runStopEntry = (
  { sequence, recordedAt }: ThreadEvent,
  stop: Pick<RunStopped, 'cause' | 'reason' | 'teamLimit'>,
): RunStopped => ({
  _tag: 'RunStopped',
  sequence,
  ...stop,
  ...(recordedAt !== null && { at: recordedAt }),
})

export const runPauseEntry = (pause: Extract<ThreadEvent, { _tag: 'RunPaused' }>) =>
  runStopEntry(pause, {
    cause: 'Paused',
    reason: pause.reason,
    ...(pause.teamLimit && { teamLimit: pause.teamLimit.percent }),
  })

export const threadStopEntry = ({
  sequence,
  recordedAt,
}: Extract<ThreadEvent, { _tag: 'RunCancelled' }>): Extract<
  TimelineEntry,
  { _tag: 'ThreadStopped' }
> => ({
  _tag: 'ThreadStopped',
  sequence,
  ...(recordedAt !== null && { at: recordedAt }),
})
