import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

export const sequenced = (events: ReadonlyArray<ThreadEventData>): ReadonlyArray<ThreadEvent> =>
  events.map((event, index) => ({ ...event, sequence: index + 1, recordedAt: null }))
