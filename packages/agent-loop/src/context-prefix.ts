import type { ResponseId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Function } from 'effect'

import { historySnapshot, sharesPrefix } from './history-lineage.ts'
import type { HistorySnapshot } from './history-lineage.ts'
import type { HistoryCut, HistoryFacts } from './history-scan.ts'
import type { OperationalState } from './operational-state.ts'
import type { ModelContext } from './thread-projections.ts'

type History = ReadonlyArray<ThreadEvent>

type Prefix = {
  readonly source: History
  readonly cut: OperationalState['compaction']
  readonly context: ModelContext
}

const prefixes = new WeakMap<object, Prefix>()

type Parts = { readonly earlier: ModelContext; readonly recent: ModelContext }

const parts = new WeakMap<ModelContext, Parts>()

export const appendContext = (earlier: ModelContext, recent: ModelContext): ModelContext => {
  const context = { ...earlier, tail: earlier.tail.concat(recent.tail) }

  parts.set(context, { earlier, recent })

  return context
}

export const contextProjection = <A extends object | boolean>(
  project: (context: ModelContext) => A,
  combine: (earlier: A, recent: A) => A,
) => {
  const read = Function.memoize(project)

  return (context: ModelContext) => {
    const pair = parts.get(context)

    return pair ? combine(read(pair.earlier), read(pair.recent)) : read(context)
  }
}

const maxSuffix = 64

const dependencies = Function.memoize(({ source }: Prefix) => {
  const responses = new Set<ResponseId>()
  const calls = new Set<ToolCallId>()

  for (const event of source) {
    if (event._tag === 'ItemCompleted') {
      responses.add(event.responseId)

      if (event.item._tag === 'ToolCall') {
        calls.add(event.item.toolCallId)
      }
    }
  }

  return { responses, calls }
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

const save = (events: History, snapshot: HistorySnapshot, context: ModelContext) => {
  const {
    lineage,
    state: { compaction: cut },
  } = snapshot

  const end = prefixEnd(events)
  const sequence = events[end - 1]?.sequence

  if (end < (prefixes.get(lineage)?.source.length ?? 0)) {
    return
  }

  if (sequence === undefined || (cut && sequence < cut.firstKept)) {
    return
  }

  const source = end === events.length ? events : events.slice(0, end)

  const tail =
    end === events.length
      ? context.tail
      : context.tail.filter((entry) => entry.sequence <= sequence)

  prefixes.set(lineage, { source, cut, context: { ...context, tail } })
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

  const prefix = prefixes.get(snapshot.lineage)

  if (prefix && prefix.cut === cut && canExtend(prefix, events)) {
    return { prefix }
  }

  return {
    save: (context: ModelContext) => save(events, snapshot, context),
  }
}
