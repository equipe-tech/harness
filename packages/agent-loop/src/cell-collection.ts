import { CellId } from '@harness/contracts/ids'
import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import { Option, Schema } from 'effect'

import { copyOnWrite } from './copy-on-write-map.ts'

export const callKey = (runId: RunId, toolCallId: ToolCallId, nested?: CellId) =>
  JSON.stringify([runId, toolCallId, nested])

export const waitToolName = 'wait'

const decodeWaitArguments = Schema.decodeUnknownOption(Schema.Struct({ cell_id: CellId }))

export const waitedCell = (
  item: Pick<Extract<TurnItem, { _tag: 'ToolCall' }>, 'name' | 'arguments'>,
) =>
  item.name === waitToolName
    ? Option.map(decodeWaitArguments(item.arguments), ({ cell_id }) => cell_id)
    : Option.none<CellId>()

type CellHandle = {
  readonly replayOf?: CellId
  readonly owner: string
  readonly toolCallId: ToolCallId
  readonly runId: RunId
  readonly ended: false | Extract<ThreadEvent, { _tag: 'CellOutputLost' }>['status']
}

type Start = Extract<ThreadEvent, { _tag: 'CellStarted' }>

type Delivery = Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>

const legacyCollected = ({ outcome }: Delivery) =>
  outcome._tag === 'Completed' &&
  !(
    typeof outcome.content === 'string' &&
    outcome.content.startsWith('Script running with cell ID ')
  )

const collects = (cell: CellHandle | undefined, event: Delivery) => {
  const explicit = event.cellDelivery

  return (
    cell?.runId === event.runId &&
    (explicit ? explicit.status === 'Collected' : cell.ended !== false && legacyCollected(event))
  )
}

export type CellBook = {
  readonly cells: ReadonlyMap<CellId, CellHandle>
  readonly targets: ReadonlyMap<string, CellId>
  readonly running: ReadonlyMap<CellId, Start>
}

export const emptyCellBook: CellBook = { cells: new Map(), targets: new Map(), running: new Map() }

export const cellDraft = (book: CellBook) => {
  const cells = copyOnWrite(book.cells)
  const targets = copyOnWrite(book.targets)
  const running = copyOnWrite(book.running)

  const recordDelivery = (event: Delivery) => {
    if (event.nested) {
      return
    }

    const key = callKey(event.runId, event.toolCallId)
    const explicit = event.cellDelivery
    const id = explicit?.cellId ?? targets.read().get(key)

    if (targets.read().has(key)) {
      targets.write().delete(key)
    }

    if (!id) {
      return
    }

    if (collects(cells.read().get(id), event)) {
      cells.write().delete(id)
    }
  }

  const endCell = (event: Extract<ThreadEvent, { _tag: 'CellEnded' | 'CellOutputLost' }>) => {
    if (event._tag === 'CellEnded' && running.read().get(event.cellId)?.runId === event.runId) {
      running.write().delete(event.cellId)
    }

    const cell = cells.read().get(event.cellId)

    if (cell?.runId !== event.runId) {
      return
    }

    if (event._tag === 'CellOutputLost' || event.status === 'InterruptedByRestart') {
      cells.write().delete(event.cellId)
    } else {
      cells.write().set(event.cellId, { ...cell, ended: event.status })
    }
  }

  const close = (runId: RunId) => {
    for (const [id, cell] of cells.read()) {
      if (cell.runId === runId) {
        cells.write().delete(id)
      }
    }
  }

  const start = (event: Start) => {
    const { runId, cellId, toolCallId, replayOf } = event
    const owner = callKey(runId, toolCallId)

    running.write().set(cellId, event)

    cells
      .write()
      .set(cellId, { owner, toolCallId, runId, ended: false, ...(replayOf && { replayOf }) })

    targets.write().set(owner, cellId)
  }

  const advance = (event: ThreadEvent) => {
    switch (event._tag) {
      case 'CellStarted':
        return start(event)
      case 'CellEnded':
      case 'CellOutputLost':
        return endCell(event)
      case 'ItemCompleted': {
        const { item, runId } = event

        if (item._tag === 'ToolCall') {
          Option.map(waitedCell(item), (id) =>
            targets.write().set(callKey(runId, item.toolCallId), id),
          )
        }

        return undefined
      }
      case 'ToolCallFinished':
        return recordDelivery(event)
      case 'RunEnded':
      case 'RunCancelled':
        return close(event.runId)
      default:
        return undefined
    }
  }

  const publish = (): CellBook => ({
    cells: cells.read(),
    targets: targets.read(),
    running: running.read(),
  })

  return { advance, publish }
}

export const cellInventory = (events: ReadonlyArray<ThreadEvent>) => {
  const draft = cellDraft(emptyCellBook)

  for (const event of events) {
    draft.advance(event)
  }

  const { running, cells } = draft.publish()

  return { running, uncollected: cells }
}
