import { Array as Arr, Option, Schema } from 'effect'

import { ToolSearch } from '../../packages/agent-loop/src/cell-discovery.ts'
import type { ResponseId, ToolCallId } from '../../packages/contracts/src/ids.ts'
import type { ThreadEvent } from '../../packages/contracts/src/thread-event.ts'

export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

const execSource = Schema.is(Schema.Struct({ code: Schema.String }))

const decodeSearch = Schema.decodeUnknownSync(ToolSearch, { onExcessProperty: 'error' })

const searchLiteral = Option.liftThrowable((source: string) =>
  decodeSearch(Bun.JSON5.parse(source)),
)

const standaloneLookup = (code: string) => {
  const source = code.trim().replace(/;$/u, '').trimEnd()
  const printed = /^text\s*\(([\s\S]*)\)$/u.exec(source)

  const expression = printed?.[1]?.trim() ?? source

  if (/^api\s*\(\s*(?:(['"`])[\w.-]+\1\s*)?\)(?:\.trim\(\))?$/u.test(expression)) {
    return true
  }

  const options = /^api\s*\(\s*(\{[\s\S]*\})\s*\)$/u.exec(expression)?.[1]

  return !!options && options.length <= 4096 && Option.isSome(searchLiteral(options))
}

const discoveryMetrics = (events: ReadonlyArray<ThreadEvent>) => {
  const started = new Set(
    events.flatMap((event) => (event._tag === 'CellStarted' ? [event.toolCallId] : [])),
  )

  const lookups = new Set<ToolCallId>()
  const discovery = new Set<ResponseId>()
  const other = new Set<ResponseId>()

  for (const event of events) {
    if (event._tag !== 'ItemCompleted' || event.item._tag !== 'ToolCall') {
      continue
    }

    const { name, toolCallId, arguments: args } = event.item

    if (
      name === 'exec' &&
      started.has(toolCallId) &&
      execSource(args) &&
      standaloneLookup(args.code)
    ) {
      lookups.add(toolCallId)

      discovery.add(event.responseId)
    } else {
      other.add(event.responseId)
    }
  }

  let discoveryBytes = 0

  for (const event of events) {
    if (
      event._tag === 'ToolCallFinished' &&
      lookups.has(event.toolCallId) &&
      event.outcome._tag === 'Completed'
    ) {
      discoveryBytes += jsonBytes(event.outcome.content)
    }
  }

  return {
    discoveryCells: lookups.size,
    discoveryOnlyResponses: Arr.countBy(
      events,
      (event) =>
        event._tag === 'ResponseEnded' &&
        discovery.has(event.responseId) &&
        !other.has(event.responseId),
    ),
    discoveryBytes,
  }
}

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
    ...discoveryMetrics(events),
    failedCells: Arr.countBy(
      events,
      (event) => event._tag === 'CellEnded' && event.status === 'Failed',
    ),
    nestedCalls: nested.size,
    completedNestedCalls: Arr.countBy(
      finished,
      ({ toolCallId, outcome }) => nested.has(toolCallId) && outcome._tag === 'Completed',
    ),
    costlyRepeats: largeCalls.length - new Set(largeCalls).size,
    validationErrors: Arr.countBy(
      finished,
      ({ outcome }) =>
        outcome._tag === 'Failed' && outcome.message.startsWith('Invalid arguments for '),
    ),
  }
}
