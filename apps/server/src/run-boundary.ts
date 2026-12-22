import { CellId } from '@harness/contracts/ids'
import type { RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

export type RunBoundary = {
  readonly index: number
  readonly runs: ReadonlySet<RunId>
  readonly cells: ReadonlySet<CellId>
}

const decodeWait = Schema.decodeUnknownOption(Schema.Struct({ cell_id: CellId }))

export const waitedCell = (args: Schema.Json) =>
  Option.getOrUndefined(decodeWait(args, { onExcessProperty: 'ignore' }))?.cell_id

const independentTags = new Set<ThreadEvent['_tag']>([
  'CommandSessionOpened',
  'CommandSessionClosed',
])

const toolCallOf = (event: ThreadEvent) => {
  if (event._tag === 'ItemCompleted') {
    return event.item._tag === 'ToolCall' ? event.item : undefined
  }

  return event._tag === 'ToolCallStarted' ? event.nested : undefined
}

const noCells: ReadonlyArray<CellId> = []

const cellsOf = (event: ThreadEvent) => {
  const call = toolCallOf(event)
  const own = 'cellId' in event ? event.cellId : undefined
  const nested = 'nested' in event ? event.nested?.cellId : undefined
  const waited = call?.name === 'wait' ? waitedCell(call.arguments) : undefined

  return own || nested || waited
    ? [own, nested, waited].filter((cell) => cell !== undefined)
    : noCells
}

const firstUse = <Id>(uses: Map<Id, number>, id: Id, index: number) => {
  const first = uses.get(id) ?? index

  uses.set(id, first)

  return first
}

const usedBefore = <Id>(earlier: ReadonlySet<Id>, uses: ReadonlyMap<Id, number>, index: number) =>
  new Set([...earlier, ...[...uses].flatMap(([id, first]) => (first < index ? [id] : []))])

const traceUses = (history: ReadonlyArray<ThreadEvent>, previous: RunBoundary) => {
  const runs = new Map<RunId, number>()
  const cells = new Map<CellId, number>()
  const starts = new Set<number>()
  const reach: Array<number> = []

  for (const [offset, event] of history.slice(previous.index).entries()) {
    const index = previous.index + offset

    if (!('runId' in event) || independentTags.has(event._tag)) {
      reach.push(index)

      continue
    }

    const used = cellsOf(event)

    if (previous.runs.has(event.runId) || used.some((cell) => previous.cells.has(cell))) {
      return
    }

    if (event._tag === 'InputAccepted' && !runs.has(event.runId)) {
      starts.add(index)
    }

    let earliest = firstUse(runs, event.runId, index)

    for (const cell of used) {
      earliest = Math.min(earliest, firstUse(cells, cell, index))
    }

    reach.push(earliest)
  }

  return { runs, cells, starts, reach }
}

export const latestRunBoundary = (
  history: ReadonlyArray<ThreadEvent>,
  previous: RunBoundary,
): RunBoundary | undefined => {
  const traced = traceUses(history, previous)

  if (traced === undefined) {
    return
  }

  const { runs, cells, starts, reach } = traced
  let earliest = history.length

  for (let index = history.length - 1; index > previous.index; index--) {
    earliest = Math.min(earliest, reach[index - previous.index] ?? index)

    if (starts.has(index) && earliest === index) {
      return {
        index,
        runs: usedBefore(previous.runs, runs, index),
        cells: usedBefore(previous.cells, cells, index),
      }
    }
  }

  return previous
}
