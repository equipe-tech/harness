import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

type CompactionEntry = Extract<TimelineEntry, { _tag: 'Compaction' }>

export const compactionEntry = ({
  sequence,
  status,
  tokens,
}: Extract<ThreadEvent, { _tag: 'CompactionEnded' }>): CompactionEntry => ({
  _tag: 'Compaction',
  sequence,
  status,
  ...(tokens && { tokens }),
})

export const queuedCompaction = (
  request: Extract<ThreadEvent, { _tag: 'CompactionRequested' }> | undefined,
): ReadonlyArray<CompactionEntry> =>
  request === undefined
    ? []
    : [{ _tag: 'Compaction', sequence: request.sequence, status: 'Queued' }]
