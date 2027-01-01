import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'

export const sequenced = (events: ReadonlyArray<ThreadEventData>): ReadonlyArray<ThreadEvent> =>
  events.map((event, index) => ({ ...event, sequence: index + 1, recordedAt: null }))

export const outcome = (events: ReadonlyArray<ThreadEvent>, id: string) =>
  events
    .filter((event) => event._tag === 'ToolCallFinished')
    .find(({ toolCallId }) => toolCallId === id)?.outcome
