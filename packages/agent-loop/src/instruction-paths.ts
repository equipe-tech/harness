import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Function, Option } from 'effect'

import { callKey } from './cell-collection.ts'
import { historySnapshot, sharesPrefix } from './history-lineage.ts'
import type { HistorySnapshot } from './history-lineage.ts'
import { latestCompaction, windowStart } from './history-scan.ts'
import type { FileOperations } from './tool-registry.ts'

type History = ReadonlyArray<ThreadEvent>

const contextStart = (events: History) =>
  Option.match(latestCompaction(events), {
    onNone: () => 0,
    onSome: ({ firstKept }) => firstKept,
  })

type CallDefinition = Parameters<FileOperations>[0]

const definedCall = (event: ThreadEvent): readonly [string, CallDefinition] | undefined => {
  if (event._tag === 'ToolCallStarted' && event.nested) {
    const { name, arguments: input, cellId } = event.nested

    return [
      callKey(event.runId, event.toolCallId, cellId),
      { name, arguments: input, nested: true },
    ]
  }

  if (event._tag !== 'ItemCompleted' || event.item._tag !== 'ToolCall') {
    return undefined
  }

  const { name, arguments: input, toolCallId } = event.item

  return [callKey(event.runId, toolCallId), { name, arguments: input, nested: false }]
}

const completedCall = (event: ThreadEvent, from: number) =>
  event._tag === 'ToolCallFinished' && event.sequence >= from && event.outcome._tag === 'Completed'
    ? callKey(event.runId, event.toolCallId, event.nested?.cellId)
    : undefined

const emptyWindow = (from: number) => ({
  from,
  definitions: new Map<string, CallDefinition | 'completed'>(),
  touched: new Set<string>(),
  delivered: new Map<string, string>(),
})

type InstructionWindow = ReturnType<typeof emptyWindow>

type Prefix = {
  readonly source: History
  readonly window: InstructionWindow
}

const stableSource = (events: History) => {
  let end = events.length

  while (
    events[end - 1]?._tag === 'InputAccepted' ||
    events[end - 1]?._tag === 'ProviderAccountBound'
  ) {
    end -= 1
  }

  return end === events.length ? events : events.slice(0, end)
}

const canExtend = ({ source, window }: Prefix, events: History, from: number) => {
  if (from !== window.from || source.length > events.length) {
    return false
  }

  for (let index = source.length; index < events.length; index += 1) {
    const event = events[index]
    const defined = event && definedCall(event)

    if (defined && window.definitions.get(defined[0]) === 'completed') {
      return false
    }
  }

  return source === events || sharesPrefix(events, source)
}

const defineEarlier = (
  events: History,
  start: number,
  definitions: InstructionWindow['definitions'],
  completed: ReadonlyArray<string>,
) => {
  const missing = new Set(completed.filter((key) => !definitions.has(key)))

  for (let index = start - 1; index >= 0 && missing.size > 0; index -= 1) {
    const event = events[index]
    const defined = event === undefined ? undefined : definedCall(event)

    if (defined !== undefined && missing.delete(defined[0])) {
      definitions.set(...defined)
    }
  }
}

const readCompletions = (
  { from, definitions, delivered }: InstructionWindow,
  events: History,
  start: number,
) => {
  const completed: Array<string> = []

  for (let index = start; index < events.length; index += 1) {
    const event = events[index]

    if (event === undefined) {
      continue
    }

    const defined = definedCall(event)
    const key = completedCall(event, from)

    if (defined) {
      definitions.set(...defined)
    }

    if (key !== undefined) {
      completed.push(key)
    }

    if (event._tag === 'InstructionsLoaded' && event.sequence >= from) {
      for (const { path, text } of event.files) {
        delivered.set(path, text)
      }
    }
  }

  defineEarlier(events, start, definitions, completed)

  return completed
}

const advance = (
  window: InstructionWindow,
  events: History,
  start: number,
  fileOperations: FileOperations,
) => {
  const { definitions, touched } = window
  const completed = readCompletions(window, events, start)

  for (const key of completed) {
    const call = definitions.get(key)

    if (call && call !== 'completed') {
      for (const { path } of fileOperations(call)) {
        touched.add(path)
      }
    }

    definitions.set(key, 'completed')
  }
}

export const instructionPaths = Function.memoize((fileOperations: FileOperations) => {
  const prefixes = new WeakMap<object, Prefix>()

  const takePrefix = ({ lineage }: HistorySnapshot, events: History, from: number) => {
    const cached = prefixes.get(lineage)

    if (!cached || !canExtend(cached, events, from)) {
      return undefined
    }

    prefixes.delete(lineage)

    return cached
  }

  return (events: History) => {
    const from = contextStart(events)
    const snapshot = historySnapshot(events)
    const ordered = snapshot?.state.ordered ? snapshot : undefined
    const prefix = ordered && takePrefix(ordered, events, from)
    const window = prefix?.window ?? emptyWindow(from)
    const start = prefix?.source.length ?? (ordered ? windowStart(events, from) : 0)

    advance(window, events, start, fileOperations)

    if (ordered) {
      prefixes.set(ordered.lineage, { source: stableSource(events), window })
    }

    return { touched: [...window.touched], delivered: new Map(window.delivered) }
  }
})
