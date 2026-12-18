import { CellId } from '@harness/contracts/ids'
import type { RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { TurnItem } from '@harness/contracts/turn-item'
import { Option, Schema } from 'effect'

export const callKey = (runId: RunId, toolCallId: ToolCallId, nested?: CellId) =>
  JSON.stringify([runId, toolCallId, nested])

export const waitToolName = 'wait'

const decodeWaitArguments = Schema.decodeUnknownOption(Schema.Struct({ cell_id: CellId }))

export const waitedCell = (item: Extract<TurnItem, { _tag: 'ToolCall' }>) =>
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

export const cellInventory = (events: ReadonlyArray<ThreadEvent>) => {
  const cells = new Map<CellId, CellHandle>()
  const targets = new Map<string, CellId>()
  const running = new Map<CellId, Start>()

  const recordDelivery = (event: Delivery) => {
    if (event.nested) {
      return
    }

    const key = callKey(event.runId, event.toolCallId)
    const explicit = event.cellDelivery
    const id = explicit?.cellId ?? targets.get(key)

    targets.delete(key)

    if (!id) {
      return
    }

    const cell = cells.get(id)

    if (
      cell?.runId === event.runId &&
      (explicit ? explicit.status === 'Collected' : cell.ended && legacyCollected(event))
    ) {
      cells.delete(id)
    }
  }

  const endCell = (event: Extract<ThreadEvent, { _tag: 'CellEnded' | 'CellOutputLost' }>) => {
    if (event._tag === 'CellEnded' && running.get(event.cellId)?.runId === event.runId) {
      running.delete(event.cellId)
    }

    const cell = cells.get(event.cellId)

    if (cell?.runId !== event.runId) {
      return
    }

    if (event._tag === 'CellOutputLost' || event.status === 'InterruptedByRestart') {
      cells.delete(event.cellId)
    } else {
      cells.set(event.cellId, { ...cell, ended: event.status })
    }
  }

  const close = (runId: RunId) => {
    for (const [id, cell] of cells) {
      if (cell.runId === runId) {
        cells.delete(id)
      }
    }
  }

  events.forEach((event) => {
    switch (event._tag) {
      case 'CellStarted': {
        const { runId, cellId, toolCallId, replayOf } = event
        const owner = callKey(runId, toolCallId)

        running.set(cellId, event)

        cells.set(cellId, { owner, toolCallId, runId, ended: false, ...(replayOf && { replayOf }) })

        targets.set(owner, cellId)

        break
      }
      case 'CellEnded':
      case 'CellOutputLost':
        endCell(event)

        break
      case 'ItemCompleted': {
        const { item, runId } = event

        if (item._tag === 'ToolCall') {
          Option.map(waitedCell(item), (id) => targets.set(callKey(runId, item.toolCallId), id))
        }

        break
      }
      case 'ToolCallFinished':
        recordDelivery(event)

        break
      case 'RunEnded':
      case 'RunCancelled':
        close(event.runId)

        break
      default:
        break
    }
  })

  return { running, uncollected: cells }
}
