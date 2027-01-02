import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'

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
