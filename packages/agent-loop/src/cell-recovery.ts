import type { CellId, RunId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Function as Fn } from 'effect'
import type { Schema } from 'effect'

import { cellTransportLimit } from './cell-protocol.ts'
import type { CellTool } from './cell-protocol.ts'
import { recallToolName } from './thread-recall.ts'

type ReadReceipt = {
  readonly line?: number
  readonly name: string
  readonly args: Schema.Json
  readonly outcome: Extract<ToolOutcome, { _tag: 'Completed' }>
}

export type ReadReplay = {
  readonly cellId: CellId
  readonly reads: ReadonlyArray<ReadReceipt>
}

type Call = Extract<ThreadEvent, { _tag: 'ToolCallStarted' }>

type Result = Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>

type Receipt = {
  readonly started: number
  readonly nested: NonNullable<Call['nested']>
  readonly result: Result
}

const safe = new Set(['read', 'files', 'search'])

export const durableRead = (name: string) => safe.has(name)

export const durableTools = (tools: ReadonlyArray<CellTool>) =>
  tools.filter((tool) => durableRead(tool.name))

type Recovery = {
  readonly report: string
  readonly prefix?: string
  readonly historical?: { readonly tools: ReadonlyArray<CellTool>; readonly replay: ReadReplay }
}

type Start = Extract<ThreadEvent, { _tag: 'CellStarted' }>

type End = Extract<ThreadEvent, { _tag: 'CellEnded' }>

type Marker = End | Extract<ThreadEvent, { _tag: 'CellOutputLost' }>

const completedPair = ([call, result, extra]: ReadonlyArray<Call | Result>): Receipt | undefined =>
  call?._tag === 'ToolCallStarted' &&
  call.nested &&
  result?._tag === 'ToolCallFinished' &&
  !extra &&
  result.outcome._tag !== 'NotRunAfterRestart' &&
  result.nested?.line === call.nested.line
    ? { started: call.sequence, nested: call.nested, result }
    : undefined

const receipts = (calls: ReadonlyArray<Call | Result>, start: number, end: number) => {
  const entries: Array<Receipt> = []

  for (const pair of Map.groupBy(calls, (event) => event.toolCallId).values()) {
    const receipt = completedPair(pair)

    if (
      !receipt ||
      receipt.started <= start ||
      receipt.started >= receipt.result.sequence ||
      receipt.result.sequence >= end
    ) {
      return undefined
    }

    entries.push(receipt)
  }

  return entries
}

const journal = (history: ReadonlyArray<ThreadEvent>, runId: RunId, cellId: CellId) => {
  const events = history.filter(
    (event): event is Start | Marker | Call | Result =>
      'runId' in event &&
      event.runId === runId &&
      (event._tag === 'ToolCallStarted' || event._tag === 'ToolCallFinished'
        ? event.nested?.cellId === cellId
        : 'cellId' in event && event.cellId === cellId),
  )

  const [start, duplicate] = events.filter((event) => event._tag === 'CellStarted')

  const [end, lost, extra] = events.filter(
    (event) => event._tag === 'CellEnded' || event._tag === 'CellOutputLost',
  )

  if (
    !start ||
    duplicate ||
    end?._tag !== 'CellEnded' ||
    extra ||
    start.sequence >= end.sequence ||
    (lost && !validLoss(end, lost))
  ) {
    return undefined
  }

  const calls = events.filter(
    (event) => event._tag === 'ToolCallStarted' || event._tag === 'ToolCallFinished',
  )

  const entries = receipts(calls, start.sequence, end.sequence)

  return entries && { start, end, lost, entries }
}

const validLoss = (end: End, lost: Marker) =>
  end.sequence < lost.sequence &&
  end.status !== 'InterruptedByRestart' &&
  (lost._tag === 'CellOutputLost'
    ? lost.status === end.status
    : lost.status === 'InterruptedByRestart')

const readReceipt = (
  { nested: { name, arguments: args }, result: { outcome } }: Receipt,
  tools: ReadonlyArray<CellTool>,
): ReadReceipt | undefined =>
  durableRead(name) &&
  tools.some((tool) => tool.name === name) &&
  outcome._tag === 'Completed' &&
  typeof outcome.content === 'string' &&
  Buffer.byteLength(JSON.stringify(outcome.content)) <= cellTransportLimit
    ? { name, args, outcome }
    : undefined

const checkpointOwner = (history: ReadonlyArray<ThreadEvent>, start: Start) => {
  const [owner, duplicate] = history.filter(
    (event): event is Extract<ThreadEvent, { _tag: 'ItemCompleted' }> =>
      event._tag === 'ItemCompleted' &&
      event.runId === start.runId &&
      event.item._tag === 'ToolCall' &&
      event.item.toolCallId === start.toolCallId,
  )

  if (
    duplicate ||
    owner?.item._tag !== 'ToolCall' ||
    owner.item.name !== 'exec' ||
    owner.sequence >= start.sequence
  ) {
    return undefined
  }

  return owner.item.arguments
}

const sequentialReads = (entries: ReadonlyArray<Receipt>, tools: ReadonlyArray<CellTool>) => {
  const reads: Array<ReadReceipt> = []
  let previous = 0

  for (const entry of entries) {
    const read = readReceipt(entry, tools)

    if (!read || entry.started <= previous) {
      return undefined
    }

    reads.push({ ...read, line: entry.nested.line })

    previous = entry.result.sequence
  }

  return reads
}

export const checkpointReads = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  cellId: CellId,
  tools: ReadonlyArray<CellTool>,
) => {
  const source = journal(history, runId, cellId)

  if (
    !source ||
    source.start.replayOf ||
    source.end.replayOf ||
    source.lost?._tag === 'CellEnded'
  ) {
    return undefined
  }

  const { start, end, entries } = source

  if (!end.checkpoint || end.status !== 'Completed') {
    return undefined
  }

  const args = checkpointOwner(history, start)
  const reads = sequentialReads(entries, tools)

  return args && reads ? { args, checkpoint: end.checkpoint, replay: { cellId, reads } } : undefined
}

const restartMarkers = Fn.memoize((events: ReadonlyArray<ThreadEvent>) =>
  Map.groupBy(
    events.filter(
      (event): event is Marker =>
        event._tag === 'CellOutputLost' ||
        (event._tag === 'CellEnded' && event.status === 'InterruptedByRestart'),
    ),
    ({ cellId }) => cellId,
  ),
)

export const restartReceipts = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  cellId: CellId,
  tools: ReadonlyArray<CellTool>,
): Recovery | undefined => {
  const markers = restartMarkers(history).get(cellId)

  if (!markers?.some((event) => event.runId === runId)) {
    return undefined
  }

  const source = journal(history, runId, cellId)

  if (!source) {
    return { report: 'Ambiguous receipts. Inspect history and external state before retrying.' }
  }

  const { start, end, entries } = source

  if (end.checkpoint && end.status === 'Completed') {
    return {
      report:
        'A durable checkpoint was saved. Use wait with resume:true to replay its reads and continue without live tools.',
    }
  }

  const replayOf = start.replayOf ?? end.replayOf

  if (replayOf) {
    return {
      report: `Historical cell only. No live tools ran. Use wait on source cell ${replayOf}.`,
    }
  }

  return {
    ...recordedReads(entries, end, tools),
    prefix:
      end.status === 'InterruptedByRestart'
        ? `Restart interrupted cell ${cellId}. The cell was not replayed.\n`
        : `Cell ${cellId} output lost on restart.\n`,
  }
}

const reportPointer = (name: string, sequence: number) =>
  name === recallToolName ? '(not recallable)' : `[${sequence}]`

const recordedReads = (
  entries: ReadonlyArray<Receipt>,
  end: End,
  tools: ReadonlyArray<CellTool>,
) => {
  const { cellId, status } = end
  const interrupted = status === 'InterruptedByRestart'
  const reads: Array<ReadReceipt> = []

  const report = [
    ...(interrupted
      ? []
      : [
          `The cell already ended (${status}) before its output was lost. Check committed thread values.`,
        ]),
    'Inspect external state before retrying changes or commands. Brackets are result sequences for recall.',
  ]

  for (const entry of entries) {
    const {
      nested: { name, line },
      result,
    } = entry

    const { outcome } = result

    const eligible = interrupted ? readReceipt(entry, tools) : undefined

    if (eligible) {
      reads.push(eligible)
    }

    const resultStatus =
      outcome._tag === 'InterruptedByRestart' ? 'unknown after restart' : outcome._tag

    const pointer = reportPointer(name, result.sequence)

    report.push(
      `${pointer} line ${line} ${name}: ${resultStatus}${eligible ? ' (recorded read)' : ''}`,
    )
  }

  if (reads.length === 0) {
    return { report: report.join('\n') }
  }

  report.push(
    `To process historical data, call wait again with cell_id ${cellId} and JavaScript in replay_code.`,
    'Call only the recorded reads in listed order with identical arguments. No live tools, store or load.',
  )

  return {
    report: report.join('\n'),
    historical: {
      replay: { cellId, reads },
      tools: tools.filter((tool) => reads.some((read) => read.name === tool.name)),
    },
  }
}
