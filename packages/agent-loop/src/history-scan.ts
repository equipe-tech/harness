import type { CellId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent, ThreadEventData } from '@harness/contracts/thread-event'
import { HashMap, Option } from 'effect'

import { cellInventory, waitToolName } from './cell-collection.ts'
import { operationalState } from './history-lineage.ts'
import { furthestInherited, runTasksOf } from './operational-state.ts'
import type { AcceptedInput, InheritedCompaction, OperationalState } from './operational-state.ts'
import { foldRunTasks, isTaskEvent, runTaskLists } from './run-tasks.ts'
import { unseenThreadWaits } from './thread-coordination.ts'
import { latestResponseSequence, projectThreadRun, waitsForRun } from './thread-status.ts'

export type HistoryCut = Pick<
  Extract<ThreadEventData, { _tag: 'HistoryCompacted' }>,
  'firstKept' | 'runId'
>

type Answer = Extract<ThreadEvent, { _tag: 'QuestionAnswered' }>

type HistoryScan = {
  readonly tasks: Array<ThreadEvent>
  readonly answers: Array<Answer>
  readonly accepted: Array<AcceptedInput>
  readonly cells: Array<ThreadEvent>
  reused: boolean
  misplaced: boolean
}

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

const knownFacts = (
  state: OperationalState,
  active: RunId | undefined,
  compacting: RunId | undefined,
) => {
  const ofRun = <A>(map: HashMap.HashMap<RunId, ReadonlyArray<A>>): ReadonlyArray<A> =>
    compacting === undefined ? [] : Option.getOrElse(HashMap.get(map, compacting), () => [])

  return {
    tasks: runTaskLists(runTasksOf(state, active)),
    answers: ofRun(state.answers),
    accepted: ofRun(state.accepted),
    uncollected: () => state.cells.cells,
    misplaced: false,
  }
}

export const historyFacts = (
  events: ReadonlyArray<ThreadEvent>,
  cut: HistoryCut | undefined,
  start: number,
) => {
  const active = projectThreadRun(events).runId
  const state = operationalState(events)
  const since = active === undefined ? 0 : latestResponseSequence(events, active)
  const waits = active === undefined ? [] : waitsForRun(events, active)
  const returned = active === undefined ? [] : unseenThreadWaits(events, active, since)

  if (state?.ordered === true) {
    return { ...knownFacts(state, active, cut?.runId), since, waits, returned }
  }

  const scan = scanHistory(events, cut, start)

  return {
    since,
    waits,
    returned,
    tasks: runTaskLists(foldRunTasks(scan.tasks, active)),
    answers: scan.answers,
    accepted: scan.accepted,
    uncollected: () => cellInventory(cellEvents(events, scan)).uncollected,
    misplaced: scan.misplaced,
  }
}

export type HistoryFacts = ReturnType<typeof historyFacts>

const orderedWindowStart = (events: ReadonlyArray<ThreadEvent>, firstKept: number) => {
  let start = 0
  let end = events.length

  while (start < end) {
    const middle = start + Math.floor((end - start) / 2)

    if ((events[middle]?.sequence ?? Number.NEGATIVE_INFINITY) >= firstKept) {
      end = middle
    } else {
      start = middle + 1
    }
  }

  return start
}

export const windowStart = (events: ReadonlyArray<ThreadEvent>, firstKept: number) => {
  if (operationalState(events)?.ordered) {
    return orderedWindowStart(events, firstKept)
  }

  let start = events.length

  while (start > 0 && (events[start - 1]?.sequence ?? Number.NEGATIVE_INFINITY) >= firstKept) {
    start -= 1
  }

  return start
}

export const latestCompaction = (events: ReadonlyArray<ThreadEvent>) => {
  const state = operationalState(events)

  return Option.fromUndefinedOr(
    state === undefined
      ? events.findLast(
          (event): event is Extract<ThreadEvent, { _tag: 'HistoryCompacted' }> =>
            event._tag === 'HistoryCompacted',
        )
      : state.compaction,
  )
}

export const latestInheritedCompaction = (events: ReadonlyArray<ThreadEvent>) => {
  const state = operationalState(events)

  return state === undefined
    ? events.reduce<InheritedCompaction | undefined>(furthestInherited, undefined)
    : state.inherited
}
