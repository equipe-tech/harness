import type { CellId, RunId, ToolCallId } from '@harness/contracts/ids'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ToolOutcome } from '@harness/contracts/turn-item'
import { Effect } from 'effect'
import type { Schema } from 'effect'

import { cellTransportLimit } from './cell-protocol.ts'
import type { CellTool } from './cell-protocol.ts'
import { recallToolName } from './thread-recall.ts'
import { ToolFailure } from './tool-registry.ts'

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

type Entry = {
  readonly call: Extract<ThreadEvent, { _tag: 'ToolCallStarted' }>
  result?: Extract<ThreadEvent, { _tag: 'ToolCallFinished' }>
}

const safe = new Set(['read', 'files', 'search'])

export const durableRead = (name: string) => safe.has(name)

export const durableTools = (tools: ReadonlyArray<CellTool>) =>
  tools.filter((tool) => durableRead(tool.name))

const unavailable = (report?: string) => ({
  report,
  replay: Effect.fail(
    new ToolFailure({
      message: 'No eligible interrupted reads for this run. No live tools ran.',
    }),
  ),
})

type NestedEvent = Extract<ThreadEvent, { _tag: 'ToolCallStarted' | 'ToolCallFinished' }>

const accept = (entries: Map<ToolCallId, Entry>, event: NestedEvent) => {
  const entry = entries.get(event.toolCallId)

  if (event._tag === 'ToolCallStarted' && !entry) {
    entries.set(event.toolCallId, { call: event })

    return true
  }

  if (
    event._tag === 'ToolCallFinished' &&
    entry &&
    !entry.result &&
    event.outcome._tag !== 'NotRunAfterRestart' &&
    event.nested?.line === entry.call.nested?.line
  ) {
    entry.result = event

    return true
  }

  return false
}

const journal = (
  history: ReadonlyArray<ThreadEvent>,
  end: Extract<ThreadEvent, { _tag: 'CellEnded' }>,
) => {
  const { runId, cellId } = end

  const starts = history
    .filter((event) => event._tag === 'CellStarted')
    .filter((event) => event.runId === runId && event.cellId === cellId)

  const [start] = starts

  if (starts.length !== 1 || !start || end.sequence <= start.sequence) {
    return undefined
  }

  const entries = new Map<ToolCallId, Entry>()

  const valid = history.every((event) => {
    if (
      (event._tag !== 'ToolCallStarted' && event._tag !== 'ToolCallFinished') ||
      event.runId !== runId ||
      event.nested?.cellId !== cellId
    ) {
      return true
    }

    return (
      start.sequence < event.sequence && event.sequence < end.sequence && accept(entries, event)
    )
  })

  return valid ? { entries, start, replayOf: start.replayOf } : undefined
}

const readReceipt = (
  name: string,
  args: Schema.Json,
  outcome: ToolOutcome,
  tools: ReadonlyArray<CellTool>,
): ReadReceipt | undefined =>
  durableRead(name) &&
  tools.some((tool) => tool.name === name) &&
  outcome._tag === 'Completed' &&
  typeof outcome.content === 'string' &&
  Buffer.byteLength(JSON.stringify(outcome.content)) <= cellTransportLimit
    ? { name, args, outcome }
    : undefined

const checkpointOwner = (
  history: ReadonlyArray<ThreadEvent>,
  start: Extract<ThreadEvent, { _tag: 'CellStarted' }>,
) => {
  const [owner, duplicate] = history
    .filter((event) => event._tag === 'ItemCompleted')
    .filter(
      (event) =>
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

const sequentialReads = (
  source: NonNullable<ReturnType<typeof journal>>,
  tools: ReadonlyArray<CellTool>,
) => {
  const reads: Array<ReadReceipt> = []
  let previous = source.start.sequence

  for (const { call, result } of source.entries.values()) {
    if (!call.nested || !result || call.sequence <= previous || result.sequence <= call.sequence) {
      return undefined
    }

    const receipt = readReceipt(call.nested.name, call.nested.arguments, result.outcome, tools)

    if (!receipt) {
      return undefined
    }

    reads.push({ ...receipt, line: call.nested.line })

    previous = result.sequence
  }

  return reads
}

export const checkpointReads = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  cellId: CellId,
  tools: ReadonlyArray<CellTool>,
) => {
  const [end, extra] = history
    .filter((event) => event._tag === 'CellEnded')
    .filter((event) => event.cellId === cellId && event.runId === runId)

  if (!end?.checkpoint || extra || end.status !== 'Completed' || end.replayOf) {
    return undefined
  }

  const source = journal(history, end)

  if (!source || source.replayOf) {
    return undefined
  }

  const args = checkpointOwner(history, source.start)
  const reads = sequentialReads(source, tools)

  return args && reads ? { args, checkpoint: end.checkpoint, replay: { cellId, reads } } : undefined
}

export const restartReceipts = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  tools: ReadonlyArray<CellTool>,
) => {
  const lost = new Set<CellId>()

  for (const event of history) {
    if (
      (event._tag === 'CellOutputLost' ||
        (event._tag === 'CellEnded' && event.status === 'InterruptedByRestart')) &&
      event.runId === runId
    ) {
      lost.add(event.cellId)
    }
  }

  const missing = unavailable()

  return (cellId: CellId) =>
    lost.has(cellId) ? readJournal(history, runId, cellId, tools) : missing
}

type End = Extract<ThreadEvent, { _tag: 'CellEnded' | 'CellOutputLost' }>

const originalEnd = ([end, lost, extra]: ReadonlyArray<End>) => {
  if (!end || end._tag !== 'CellEnded' || extra) {
    return undefined
  }

  if (lost) {
    if (end.status === 'InterruptedByRestart') {
      return undefined
    }

    return lost.status === (lost._tag === 'CellEnded' ? 'InterruptedByRestart' : end.status)
      ? end
      : undefined
  }

  return end.status === 'InterruptedByRestart' ? end : undefined
}

const readJournal = (
  history: ReadonlyArray<ThreadEvent>,
  runId: RunId,
  cellId: CellId,
  tools: ReadonlyArray<CellTool>,
) => {
  const ends = history.filter(
    (event): event is Extract<ThreadEvent, { _tag: 'CellEnded' | 'CellOutputLost' }> =>
      (event._tag === 'CellEnded' || event._tag === 'CellOutputLost') &&
      event.runId === runId &&
      event.cellId === cellId,
  )

  const end = originalEnd(ends)
  const source = end && journal(history, end)

  if (!source || !end) {
    return unavailable('Ambiguous receipts. Inspect history and external state before retrying.')
  }

  if (end.checkpoint && end.status === 'Completed') {
    return unavailable(
      'A durable checkpoint was saved. Use wait with resume:true to replay its reads and continue without live tools.',
    )
  }

  if (source.replayOf) {
    return unavailable(
      `Historical cell only. No live tools ran. Use wait on source cell ${source.replayOf}.`,
    )
  }

  return {
    ...recordedReads(source.entries, end, tools),
    prefix:
      end.status === 'InterruptedByRestart'
        ? `Restart interrupted cell ${cellId}. The cell was not replayed.\n`
        : `Cell ${cellId} output lost on restart.\n`,
  }
}

const reportPointer = (name: string, sequence: number) =>
  name === recallToolName ? '(not recallable)' : `[${sequence}]`

const recordedReads = (
  entries: ReadonlyMap<ToolCallId, Entry>,
  end: Extract<ThreadEvent, { _tag: 'CellEnded' }>,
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

  for (const { call, result } of entries.values()) {
    const nested = call.nested

    if (!nested || !result) {
      return unavailable('Incomplete receipts. Inspect history and external state before retrying.')
    }

    const { name, line, arguments: args } = nested
    const { outcome } = result

    const eligible = interrupted ? readReceipt(name, args, outcome, tools) : undefined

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
    return unavailable(report.join('\n'))
  }

  report.push(
    `To process historical data, call wait again with cell_id ${cellId} and JavaScript in replay_code.`,
    'Call only the recorded reads in listed order with identical arguments. No live tools, store or load.',
  )

  return {
    report: report.join('\n'),
    replay: Effect.succeed({
      replay: { cellId, reads },
      tools: tools.filter((tool) => reads.some((read) => read.name === tool.name)),
    }),
  }
}
