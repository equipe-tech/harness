import type { CellId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Option, Schema } from 'effect'

export const callKey = (runId: RunId, toolCallId: ToolCallId, nested?: CellId) =>
  JSON.stringify([runId, toolCallId, nested])

export const waitToolName = 'wait'

const decodeWaitArguments = Schema.decodeUnknownOption(Schema.Struct({ cell_id: Schema.String }))

export const waitedCell = ({
  name,
  arguments: input,
}: {
  readonly name: string
  readonly arguments: Schema.Json
}) =>
  name === waitToolName
    ? Option.map(decodeWaitArguments(input), ({ cell_id }) => cell_id)
    : Option.none<string>()

type CellHandle = {
  readonly replayOf?: CellId
  readonly owner: string
  readonly runId: RunId
  readonly ended: false | Extract<ThreadEvent, { _tag: 'CellOutputLost' }>['status']
}

type CellTracker = {
  readonly cells: Map<CellId, CellHandle>
  readonly waits: Map<string, string>
}

const deleteCells = (
  tracker: CellTracker,
  matches: (cellId: CellId, cell: CellHandle) => boolean,
) => {
  for (const [cellId, cell] of tracker.cells) {
    if (matches(cellId, cell)) {
      tracker.cells.delete(cellId)
    }
  }
}

const endCell = (tracker: CellTracker, event: Extract<ThreadEvent, { _tag: 'CellEnded' }>) => {
  const cell = tracker.cells.get(event.cellId)

  if (cell && event.status !== 'InterruptedByRestart') {
    tracker.cells.set(event.cellId, { ...cell, ended: event.status })
  } else {
    tracker.cells.delete(event.cellId)
  }
}

const recordWait = (
  tracker: CellTracker,
  event: Extract<ThreadEvent, { _tag: 'ItemCompleted' }>,
) => {
  if (event.item._tag === 'ToolCall') {
    const key = callKey(event.runId, event.item.toolCallId)

    Option.map(waitedCell(event.item), (cellId) => tracker.waits.set(key, cellId))
  }
}

const collectCells = (tracker: CellTracker, key: string) =>
  deleteCells(
    tracker,
    (cellId, cell) => cell.ended && (cell.owner === key || tracker.waits.get(key) === cellId),
  )

const recordDelivery = (
  tracker: CellTracker,
  event: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>,
) => {
  if (event.nested) {
    return
  }

  const { cellDelivery, outcome } = event

  if (cellDelivery) {
    if (
      cellDelivery.status === 'Collected' &&
      tracker.cells.get(cellDelivery.cellId)?.runId === event.runId
    ) {
      tracker.cells.delete(cellDelivery.cellId)
    }

    return
  }

  if (
    outcome._tag === 'Completed' &&
    !(
      typeof outcome.content === 'string' &&
      outcome.content.startsWith('Script running with cell ID ')
    )
  ) {
    collectCells(tracker, callKey(event.runId, event.toolCallId))
  }
}

const trackCell = (tracker: CellTracker, event: ThreadEvent) => {
  switch (event._tag) {
    case 'CellStarted':
      tracker.cells.set(event.cellId, {
        owner: callKey(event.runId, event.toolCallId),
        runId: event.runId,
        ended: false,
        ...(event.replayOf && { replayOf: event.replayOf }),
      })

      break
    case 'CellEnded':
      endCell(tracker, event)

      break
    case 'CellOutputLost':
      tracker.cells.delete(event.cellId)

      break
    case 'ItemCompleted':
      recordWait(tracker, event)

      break
    case 'ToolCallFinished':
      recordDelivery(tracker, event)

      break
    case 'RunEnded':
    case 'RunCancelled':
      deleteCells(tracker, (_, cell) => cell.runId === event.runId)

      break
    default:
      break
  }
}

export const uncollectedCells = (
  events: ReadonlyArray<ThreadEvent>,
): ReadonlyMap<CellId, CellHandle> => {
  const tracker: CellTracker = { cells: new Map(), waits: new Map() }

  for (const event of events) {
    trackCell(tracker, event)
  }

  return tracker.cells
}

export const collectableCells = (events: ReadonlyArray<ThreadEvent>) =>
  new Set(Array.from(uncollectedCells(events).values(), ({ owner }) => owner))
