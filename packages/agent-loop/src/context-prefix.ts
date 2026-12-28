import type { ResponseId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Function } from 'effect'

import { historyPrefix, historySnapshot, sharesPrefix } from './history-lineage.ts'
import type { HistorySnapshot } from './history-lineage.ts'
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
  readonly self: ModelContext
  readonly earlier: ModelContext
  readonly recent: ModelContext
}

const parts = new WeakMap<object, Parts>()

const detachers = new Set<(context: ModelContext) => void>()

const detachContext = (context: ModelContext) => {
  for (const detach of detachers) {
    detach(context)
  }

  parts.delete(context)
}

export const appendContext = (earlier: ModelContext, recent: ModelContext): ModelContext => {
  if (recent.tail.length === 0) {
    return earlier
  }

  const context = { ...earlier, tail: earlier.tail.concat(recent.tail) }

  parts.set(context, { self: context, earlier, recent })

  return context
}

export const contextProjection = <A extends object | boolean>(
  project: (context: ModelContext) => A,
  combine: (earlier: A, recent: A) => A,
  onDetach?: (value: A) => void,
) => {
  const cache = new WeakMap<ModelContext, A>()

  const step = (current: ModelContext, stack: Array<ModelContext>) => {
    const pair = parts.get(current)

    if (pair === undefined) {
      cache.set(current, project(current))

      return
    }

    const earlier = cache.get(pair.earlier)
    const recent = cache.get(pair.recent)

    if (earlier !== undefined && recent !== undefined) {
      cache.set(current, combine(earlier, recent))

      return
    }

    stack.push(current)

    if (recent === undefined) {
      stack.push(pair.recent)
    }

    if (earlier === undefined) {
      stack.push(pair.earlier)
    }
  }

  const read = (root: ModelContext): A => {
    const hit = cache.get(root)

    if (hit !== undefined) {
      return hit
    }

    const stack: Array<ModelContext> = [root]

    while (stack.length > 0) {
      const current = stack.pop()

      if (current !== undefined && !cache.has(current)) {
        step(current, stack)
      }
    }

    return cache.get(root) ?? project(root)
  }

  detachers.add((context) => {
    let value = cache.get(context)

    if (value === undefined) {
      const pair = parts.get(context)

      if (pair && cache.has(pair.earlier)) {
        value = read(pair.self)
      }
    }

    if (value === undefined) {
      return
    }

    const nested = typeof value === 'object' ? parts.get(value)?.self : undefined

    if (nested) {
      detachContext(nested)
    }

    onDetach?.(value)
  })

  return read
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

const canAdvance = (snapshot: HistorySnapshot, previous: Prefix | undefined, end: number) =>
  end >= (prefixes.get(snapshot.lineage)?.source.length ?? 0) &&
  (!previous || end - previous.source.length >= advanceAfter)

const trimContext = (context: ModelContext, sequence: number): ModelContext => {
  const pair = parts.get(context)

  if (pair && (pair.earlier.tail.at(-1)?.sequence ?? 0) <= sequence) {
    const recentTail = pair.recent.tail.filter((entry) => entry.sequence <= sequence)

    return recentTail.length === 0
      ? pair.earlier
      : recentTail.length === pair.recent.tail.length
        ? context
        : appendContext(pair.earlier, { ...pair.recent, tail: recentTail })
  }

  return { ...context, tail: context.tail.filter((entry) => entry.sequence <= sequence) }
}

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

  if (!canAdvance(snapshot, previous, end)) {
    return
  }

  const source = historyPrefix(events, end)
  const saved = end === events.length ? context : trimContext(context, sequence)

  if (previous && saved !== previous.context) {
    detachContext(previous.context)
  }

  prefixes.set(lineage, {
    source,
    cut,
    context: saved,
    indexed: previous && dependencies(previous),
  })
}

const stable = (facts: HistoryFacts) =>
  facts.waits.length === 0 &&
  facts.returned.length === 0 &&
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
    prefix,
    save: (context: ModelContext) => save(events, snapshot, context, prefix),
  }
}
