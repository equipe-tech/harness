import type { CompactionId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

export const pendingCompaction = (events: ReadonlyArray<ThreadEvent>): CompactionId | undefined => {
  const latest = events.findLast(
    (event) => event._tag === 'CompactionRequested' || event._tag === 'CompactionEnded',
  )

  return latest?._tag === 'CompactionRequested' ? latest.compaction : undefined
}

export const stoppedCompaction = (
  events: ReadonlyArray<ThreadEvent>,
): ReadonlyArray<ThreadEventData> => {
  const compaction = pendingCompaction(events)

  return compaction === undefined
    ? []
    : [{ _tag: 'CompactionEnded', compaction, status: 'Stopped' }]
}
