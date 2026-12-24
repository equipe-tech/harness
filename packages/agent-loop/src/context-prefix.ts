import type { ResponseId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Function, HashMap } from 'effect'

import { historyPrefix, historySnapshot, sharesPrefix } from './history-lineage.ts'
import type { HistorySnapshot } from './history-lineage.ts'
import { windowStart } from './history-scan.ts'
import type { HistoryCut, HistoryFacts } from './history-scan.ts'
import type { OperationalState } from './operational-state.ts'
import type { ModelContext } from './thread-projections.ts'

type History = ReadonlyArray<ThreadEvent>

type Dependencies = {
  readonly length: number
  readonly responses: Set<ResponseId>
  readonly calls: Set<ToolCallId>
}

type Prefix = {
  readonly indexed: Dependencies | undefined
  readonly source: History
  readonly cut: OperationalState['compaction']
  readonly context: ModelContext
}

const prefixes = new WeakMap<object, Prefix>()

type Parts = {
  readonly earlier: ModelContext
  readonly recent: ModelContext
  readonly origin: { readonly history: History; readonly start: number } | undefined
}

const parts = new WeakMap<ModelContext, Parts>()

export const appendContext = (
  earlier: ModelContext,
  recent: ModelContext,
  origin?: Parts['origin'],
): ModelContext => {
  const context = { ...earlier, tail: earlier.tail.concat(recent.tail) }

  parts.set(context, { earlier, recent, origin })

  return context
}

const carriers: Array<(source: ModelContext, copy: ModelContext) => void> = []

export const contextProjection = <A extends object | boolean>(
  project: (context: ModelContext) => A,
  combine: (earlier: A, recent: A) => A,
) => {
  const known = new WeakMap<ModelContext, A>()

  const read = (context: ModelContext): A => {
    const found = known.get(context)

    if (found !== undefined) {
      return found
    }

    const pair = parts.get(context)
    const value = pair ? combine(read(pair.earlier), read(pair.recent)) : project(context)

    known.set(context, value)

    return value
  }

  carriers.push((source, copy) => known.set(copy, read(source)))

  return read
}

const standalone = (source: ModelContext): ModelContext => {
  const copy = { ...source }

  for (const carry of carriers) {
    carry(source, copy)
  }

  return copy
}

const maxSuffix = 64
const advanceAfter = maxSuffix / 2

const dependencies = Function.memoize(({ source, indexed }: Prefix): Dependencies => {
  const { length, responses, calls } = indexed ?? {
    length: 0,
    responses: new Set<ResponseId>(),
    calls: new Set<ToolCallId>(),
  }

  for (let index = length; index < source.length; index += 1) {
    const event = source[index]

    if (event?._tag === 'ItemCompleted') {
      responses.add(event.responseId)

      if (event.item._tag === 'ToolCall') {
        calls.add(event.item.toolCallId)
      }
    }
  }

  return { length: source.length, responses, calls }
})

const changesPrefix = (prefix: Prefix, event: ThreadEvent) => {
  switch (event._tag) {
    case 'ItemCompleted':
      return dependencies(prefix).responses.has(event.responseId)
    case 'ToolCallStarted':
    case 'ToolCallFinished':
      return event.nested === undefined && dependencies(prefix).calls.has(event.toolCallId)
    case 'CommandSessionClosed':
    case 'CommandSessionOpened':
      return true
    default:
      return false
  }
}

const canExtend = (prefix: Prefix, events: History) => {
  const length = prefix.source.length

  if (events.length < length || events.length - length > maxSuffix) {
    return false
  }

  for (let index = length; index < events.length; index += 1) {
    const event = events[index]

    if (event && changesPrefix(prefix, event)) {
      return false
    }
  }

  return sharesPrefix(events, prefix.source)
}

const prefixEnd = (events: History) => {
  let end = events.length

  while (events[end - 1]?._tag === 'InputAccepted') {
    end -= 1
  }

  return end
}

const canAdvance = (
  snapshot: HistorySnapshot,
  previous: Prefix | undefined,
  end: number,
  trimmed: boolean,
) =>
  end >= (prefixes.get(snapshot.lineage)?.source.length ?? 0) &&
  (!previous || end - previous.source.length >= (trimmed ? advanceAfter : 1))

const save = (
  events: History,
  snapshot: HistorySnapshot,
  context: ModelContext,
  previous: Prefix | undefined,
) => {
  const {
    lineage,
    state: { compaction: cut },
  } = snapshot

  const end = prefixEnd(events)
  const sequence = events[end - 1]?.sequence

  if (sequence === undefined || (cut && sequence < cut.firstKept)) {
    return
  }

  const trimmed = end < events.length

  if (!canAdvance(snapshot, previous, end, trimmed)) {
    return
  }

  prefixes.set(lineage, {
    source: historyPrefix(events, end),
    cut,
    context: trimmed
      ? { ...context, tail: context.tail.filter((entry) => entry.sequence <= sequence) }
      : standalone(context),
    indexed: previous && dependencies(previous),
  })
}

const stable = (facts: HistoryFacts) =>
  facts.tasks.open.length === 0 &&
  facts.tasks.closed.length === 0 &&
  facts.answers.length === 0 &&
  facts.uncollected().size === 0

export const contextPrefix = (
  events: History,
  cut: HistoryCut | undefined,
  facts: HistoryFacts,
) => {
  const snapshot = historySnapshot(events)

  if (!snapshot?.state.ordered || snapshot.state.compaction !== cut || !stable(facts)) {
    return undefined
  }

  const stored = prefixes.get(snapshot.lineage)
  const prefix = stored && stored.cut === cut && canExtend(stored, events) ? stored : undefined

  return {
    start: prefix?.source.length,
    extend: (recent: ModelContext) =>
      prefix
        ? appendContext(prefix.context, recent, { history: events, start: prefix.source.length })
        : recent,
    save: (context: ModelContext) => save(events, snapshot, context, prefix),
  }
}

const rewritesBefore = (events: History, start: number, end: number) => {
  const responses = new Set<ResponseId>()
  const calls = new Set<ToolCallId>()

  for (const event of events.slice(start, end)) {
    if (event._tag === 'CellStarted') {
      return true
    }

    if (event._tag === 'ItemCompleted') {
      responses.add(event.responseId)

      if (event.item._tag === 'ToolCall') {
        calls.add(event.item.toolCallId)
      }
    }
  }

  return events
    .slice(end)
    .some((event) =>
      event._tag === 'ItemCompleted'
        ? responses.has(event.responseId)
        : (event._tag === 'ToolCallStarted' || event._tag === 'ToolCallFinished') &&
          event.nested === undefined &&
          calls.has(event.toolCallId),
    )
}

export const contextBefore = (events: History, context: ModelContext, sequence: number) => {
  const pair = parts.get(context)
  const state = historySnapshot(events)?.state

  if (pair?.origin?.history !== events || !state || !HashMap.isEmpty(state.tasks)) {
    return undefined
  }

  const {
    earlier,
    recent,
    origin: { start },
  } = pair

  const end = windowStart(events, sequence)

  if (end < start || rewritesBefore(events, start, end)) {
    return undefined
  }

  const tail = recent.tail.filter((entry) => entry.sequence < sequence)

  return appendContext(earlier, { ...recent, tail })
}
