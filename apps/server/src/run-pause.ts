import type { ThreadEvent } from '@harness/contracts/thread-event'

const pauseCleanup = new Set<ThreadEvent['_tag']>([
  'CommandSessionClosed',
  'CellEnded',
  'CellOutputLost',
  'ToolCallFinished',
  'InputWithdrawn',
  'ThreadNoticeQueued',
  'BoardReportDelivered',
])

export const pauseSettled = (
  history: ReadonlyArray<ThreadEvent>,
  index: number,
  pause: Extract<ThreadEvent, { _tag: 'RunPaused' }>,
) => {
  let cursor = index + 1
  let next = history[cursor]

  while (next && pauseCleanup.has(next._tag)) {
    cursor += 1

    next = history[cursor]
  }

  return (
    next?._tag === 'RunEnded' &&
    next.runId === pause.runId &&
    next.failure?.reason === pause.reason &&
    next.failure.message === pause.message
  )
}
