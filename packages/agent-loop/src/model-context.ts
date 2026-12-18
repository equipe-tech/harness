import type { CellId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { Option } from 'effect'

import { callKey, cellInventory, waitToolName } from './cell-collection.ts'
import {
  acceptedEntries,
  completeEntries,
  draftCalls,
  earlierDrafts,
  windowEntries,
} from './history-entries.ts'
import type { DraftEntry } from './history-entries.ts'
import type { HistoryEntry, ModelContext, ResponseItem } from './thread-projections.ts'
import { isTaskEvent, projectThreadRun } from './thread-status.ts'
import { callProgress, modelToolHistory } from './tool-history.ts'
import type { ModelToolHistory } from './tool-history.ts'

type HistoryCut = Pick<
  Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>,
  'firstKept' | 'summary' | 'runId'
>

type Accepted = {
  readonly index: number
  readonly event: Extract<ThreadEvent, { _tag: 'InputAccepted' }>
}

type HistoryScan = {
  readonly tasks: Array<ThreadEvent>
  readonly answers: Array<Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>>
  readonly accepted: Array<Accepted>
  readonly cells: Array<ThreadEvent>
  reused: boolean
  misplaced: boolean
}

type Owners = ReadonlyMap<string, ToolCallId>

export const latestCompaction = (events: ReadonlyArray<ThreadEvent>) =>
  Option.fromUndefinedOr(
    events.findLast(
      (event): event is Extract<ThreadEvent, { _tag: 'HistoryCompacted' }> =>
        event._tag === 'HistoryCompacted',
    ),
  )

type ScanRuns = { readonly active: RunId | undefined; readonly compacting: RunId | undefined }

type ScanStep = (event: ThreadEvent, index: number) => void

const isWaitCall = ({ item }: Extract<ThreadEvent, { _tag: 'ItemCompleted' }>) =>
  item._tag === 'ToolCall' && item.name === waitToolName

const cellRun = (event: ThreadEvent): RunId | undefined => {
  switch (event._tag) {
    case 'ToolCallFinished':
      return event.nested === undefined ? event.runId : undefined
    case 'ItemCompleted':
      return isWaitCall(event) ? event.runId : undefined
    case 'CellStarted':
    case 'CellEnded':
    case 'CellOutputLost':
    case 'RunEnded':
    case 'RunCancelled':
      return event.runId
    default:
      return undefined
  }
}

const cellSteps = (scan: HistoryScan): Partial<Record<ThreadEvent['_tag'], ScanStep>> => {
  const closed = new Set<RunId>()
  const started = new Set<CellId>()

  const keep: ScanStep = (event) => {
    const runId = cellRun(event)

    if (runId !== undefined && !closed.has(runId)) {
      scan.cells.push(event)
    }
  }

  const close: ScanStep = (event) => {
    if (event._tag === 'RunEnded' || event._tag === 'RunCancelled') {
      closed.add(event.runId)
    }
  }

  return {
    CellStarted: (event, index) => {
      if (event._tag === 'CellStarted') {
        scan.reused ||= started.has(event.cellId)

        started.add(event.cellId)
      }

      keep(event, index)
    },
    CellEnded: keep,
    CellOutputLost: keep,
    ToolCallFinished: keep,
    ItemCompleted: keep,
    RunEnded: close,
    RunCancelled: close,
  }
}

const runSteps = (
  scan: HistoryScan,
  { active, compacting }: ScanRuns,
): Partial<Record<ThreadEvent['_tag'], ScanStep>> => {
  const task: ScanStep = (event) => {
    if (isTaskEvent(event) && event.runId === active) {
      scan.tasks.push(event)
    }
  }

  return {
    QuestionAnswered: (event) => {
      if (event._tag === 'QuestionAnswered' && event.runId === compacting) {
        scan.answers.push(event)
      }
    },
    InputAccepted: (event, index) => {
      if (event._tag === 'InputAccepted' && event.runId === compacting) {
        scan.accepted.push({ index, event })
      }
    },
    TaskDelegated: task,
    WorkerMessaged: task,
    TaskAsked: task,
    TaskFinished: task,
  }
}

const scanHistory = (
  events: ReadonlyArray<ThreadEvent>,
  cut: Pick<HistoryCut, 'firstKept' | 'runId'> | undefined,
  start: number,
): HistoryScan => {
  const runs = { active: projectThreadRun(events).runId, compacting: cut?.runId }
  const firstKept = cut?.firstKept ?? Number.POSITIVE_INFINITY

  const scan: HistoryScan = {
    tasks: [],
    answers: [],
    accepted: [],
    cells: [],
    reused: false,
    misplaced: false,
  }

  const steps = { ...(cut && cellSteps(scan)), ...runSteps(scan, runs) }

  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]

    if (event === undefined) {
      continue
    }

    if (index < start && event.sequence >= firstKept) {
      scan.misplaced = true
    }

    steps[event._tag]?.(event, index)
  }

  scan.tasks.reverse()

  scan.answers.reverse()

  scan.accepted.reverse()

  scan.cells.reverse()

  return scan
}

const cellEvents = (events: ReadonlyArray<ThreadEvent>, scan: HistoryScan) =>
  scan.reused ? events.filter((event) => cellRun(event) !== undefined) : scan.cells

const windowStart = (events: ReadonlyArray<ThreadEvent>, firstKept: number) => {
  let start = events.length

  while (start > 0 && (events[start - 1]?.sequence ?? Number.NEGATIVE_INFINITY) >= firstKept) {
    start -= 1
  }

  return start
}

const heldOwners = (
  events: ReadonlyArray<ThreadEvent>,
  tools: ModelToolHistory,
  scan: HistoryScan,
): Owners => {
  const owners = new Map(tools.held)

  for (const { owner, toolCallId } of cellInventory(
    cellEvents(events, scan),
  ).uncollected.values()) {
    owners.set(owner, toolCallId)
  }

  for (const { runId, toolCallId } of scan.answers) {
    owners.set(callKey(runId, toolCallId), toolCallId)
  }

  return owners
}

const ownsCall = (owners: Owners, runId: RunId, items: ReadonlyArray<ResponseItem>) =>
  items.some((item) => item._tag === 'ToolCall' && owners.has(callKey(runId, item.toolCallId)))

const holdsDraft =
  (owners: Owners, compacting: RunId) =>
  (entry: DraftEntry): boolean =>
    entry._tag === 'Message'
      ? entry.message._tag === 'UserMessage' && entry.runId === compacting
      : ownsCall(owners, entry.runId, entry.items)

export const heldBeforeCut = (events: ReadonlyArray<ThreadEvent>, compacting: RunId) => {
  const scan = scanHistory(events, { firstKept: Number.POSITIVE_INFINITY, runId: compacting }, 0)
  const tools = modelToolHistory(events, scan.tasks, callProgress(events, events.length))
  const owners = heldOwners(events, tools, scan)

  return (entry: HistoryEntry) =>
    entry._tag === 'Response'
      ? ownsCall(owners, entry.runId, entry.response.items)
      : entry.message._tag === 'UserMessage' && entry.runId === compacting
}

const splitAtCut = (
  events: ReadonlyArray<ThreadEvent>,
  cut: HistoryCut,
  start: number,
  scan: HistoryScan,
  tools: ModelToolHistory,
  recent: ReturnType<typeof windowEntries>,
) => {
  const owners = heldOwners(events, tools, scan)
  const held = holdsDraft(owners, cut.runId)
  const earlier = earlierDrafts(events, start, recent.responses, new Set(owners.values()))

  const kept = recent.entries.filter(
    (entry) => entry._tag !== 'ResponseDraft' || !earlier.has(entry.responseId),
  )

  const before = [
    ...acceptedEntries(events, scan.accepted, start),
    ...earlier.values().map(({ index, draft }) => ({ index, entry: draft })),
  ]
    .sort((left, right) => left.index - right.index)
    .map(({ entry }) => entry)

  return {
    held: [...before, ...kept.filter(({ sequence }) => sequence < cut.firstKept)].filter(held),
    tail: kept.filter(({ sequence }) => sequence >= cut.firstKept),
  }
}

export const modelContext = (
  events: ReadonlyArray<ThreadEvent>,
  cut: Option.Option<HistoryCut> = latestCompaction(events),
): ModelContext => {
  const window = Option.getOrUndefined(cut)
  const bound = window === undefined ? 0 : windowStart(events, window.firstKept)
  const scan = scanHistory(events, window, bound)
  const start = scan.misplaced ? 0 : bound
  const progress = callProgress(events, start)
  const tools = modelToolHistory(events, scan.tasks, progress)
  const recent = windowEntries(events, start, tools.notice)

  const { held, tail } =
    window === undefined
      ? { held: [], tail: recent.entries }
      : splitAtCut(events, window, start, scan, tools, recent)

  progress.resolve(draftCalls([...held, ...tail]))

  return {
    summary: Option.map(cut, ({ summary }) => summary),
    held: completeEntries(held, tools),
    tail: completeEntries(tail, tools),
  }
}
