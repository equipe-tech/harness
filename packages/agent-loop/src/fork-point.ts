import type { ThreadEvent } from '@harness/contracts/thread-event'

const closing = new Set<ThreadEvent['_tag']>([
  'ResponseEnded',
  'ResponseRetryScheduled',
  'InputAccepted',
  'HistoryCompacted',
  'InstructionsLoaded',
  'AttachmentsWithheld',
  'ThreadNoticeRead',
  'RoomPostsRead',
  'RunPaused',
  'RunCancelled',
  'RunEnded',
])

const closesResponse = (event: ThreadEvent) => {
  switch (event._tag) {
    case 'ProviderAccountBound':
      return event.fallbackFrom !== undefined
    case 'ToolCallFinished':
      return (
        event.outcome._tag === 'InterruptedByRestart' || event.outcome._tag === 'NotRunAfterRestart'
      )
    case 'CellEnded':
      return event.status === 'InterruptedByRestart'
    default:
      return closing.has(event._tag)
  }
}

export const forkPoint = (events: ReadonlyArray<ThreadEvent>, live = true) => {
  const last = events.at(-1)?.sequence ?? 0

  const latest = live ? events.findLast((event) => event._tag === 'ItemCompleted') : undefined

  if (latest === undefined) {
    return last
  }

  const start = events.findIndex(
    (event) => event._tag === 'ItemCompleted' && event.responseId === latest.responseId,
  )

  return events.slice(start).some(closesResponse) ? last : (events[start - 1]?.sequence ?? 0)
}
