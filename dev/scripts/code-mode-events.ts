import { Array as Arr } from 'effect'

import type { ThreadEvent } from '../../packages/contracts/src/thread-event.ts'

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

export const eventMetrics = (events: ReadonlyArray<ThreadEvent>) => {
  const nested = new Map(
    events.flatMap((event) =>
      event._tag === 'ToolCallStarted' && event.nested
        ? [[event.toolCallId, event.nested] as const]
        : [],
    ),
  )

  const finished = events.filter((event) => event._tag === 'ToolCallFinished')

  const largeCalls = finished.flatMap(({ toolCallId, outcome }) => {
    const call = nested.get(toolCallId)

    return call && outcome._tag === 'Completed' && jsonBytes(outcome.content) >= 8192
      ? [JSON.stringify([call.name, call.arguments])]
      : []
  })

  return {
    scripts: Arr.countBy(events, (event) => event._tag === 'CellStarted'),
    failedCells: Arr.countBy(
      events,
      (event) => event._tag === 'CellEnded' && event.status === 'Failed',
    ),
    nestedCalls: nested.size,
    costlyRepeats: largeCalls.length - new Set(largeCalls).size,
    validationErrors: Arr.countBy(
      finished,
      ({ outcome }) =>
        outcome._tag === 'Failed' && outcome.message.startsWith('Invalid arguments for '),
    ),
  }
}
