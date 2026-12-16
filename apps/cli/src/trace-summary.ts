import {
  commandProcessSpan,
  historyWriteSpan,
  modelResponseSpan,
  serverStallSpan,
  TraceLine,
  workspaceDurationLimitMs,
  WorkspaceRecovery,
  workspaceRecoverySpan,
} from '@harness/contracts/server-trace'
import type { ChildGroup, SpanRecord, TraceRecord } from '@harness/contracts/server-trace'
import { Array as Arr, Option, Schema } from 'effect'

import { tokenTables } from './token-summary.ts'

type VitalsRecord = Extract<TraceRecord, { readonly _tag: 'Vitals' }>

const decodeLine = Schema.decodeUnknownOption(TraceLine)

const decodeRecovery = Schema.decodeUnknownOption(WorkspaceRecovery, { onExcessProperty: 'error' })

const topCommandCount = 5
const commandTextWidth = 80
const childGroups: ReadonlyArray<ChildGroup> = ['command', 'provider', 'inhibitor', 'other']

const recordTime = (record: TraceRecord) => (record._tag === 'Span' ? record.startedAt : record.at)

const recordEnd = (record: TraceRecord) =>
  record._tag === 'Span' ? record.startedAt + record.durationMs : record.at

const duration = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`

const mebibytes = (bytes: number) => `${Math.round(bytes / 1024 ** 2)} MiB`

const gibibytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`

const percentile = (sorted: ReadonlyArray<number>, fraction: number) =>
  sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)] ?? 0

const terminalCell = (text: string) => text.replaceAll(/[\s\p{Cc}\p{Cf}]+/gu, ' ')

const table = (header: ReadonlyArray<string>, cells: ReadonlyArray<ReadonlyArray<string>>) => {
  const rows = cells.map((row) => row.map(terminalCell))

  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column]?.length ?? 0)),
  )

  if (rows.length === 0) {
    return ['  None.']
  }

  return [header, ...rows].map(
    (row) =>
      `  ${row
        .map((cell, column) => cell.padEnd(widths[column] ?? 0))
        .join('  ')
        .trimEnd()}`,
  )
}

const spanTable = (spans: ReadonlyArray<SpanRecord>) => {
  const byName = Map.groupBy(spans, ({ name }) => name)

  const rows = Array.from(byName, ([name, group]) => {
    const sorted = group.map(({ durationMs }) => durationMs).toSorted((a, b) => a - b)

    return [
      name,
      String(group.length),
      String(group.filter(({ status }) => status === 'Failed').length),
      duration(percentile(sorted, 0.5)),
      duration(percentile(sorted, 0.95)),
      duration(sorted.at(-1) ?? 0),
    ]
  }).toSorted(([a], [b]) => (a ?? '').localeCompare(b ?? '', 'en'))

  return ['Spans', ...table(['NAME', 'COUNT', 'FAILED', 'P50', 'P95', 'MAX'], rows)]
}

const numberAttribute = (span: SpanRecord, key: string) => {
  const value = span.attributes[key]

  return typeof value === 'number' ? value : 0
}

const browserDuration = (ms: number) => (ms === workspaceDurationLimitMs ? '>=7 days' : `${ms} ms`)

const workspaceRecoveries = (spans: ReadonlyArray<SpanRecord>) => {
  const reports = spans.flatMap(({ status, attributes }) =>
    status === 'Ok' ? Option.toArray(decodeRecovery(attributes)) : [],
  )

  if (reports.length === 0) {
    return []
  }

  const groups = Arr.groupBy(reports, ({ cause, outcome }) => `${cause}:${outcome}`)

  const rows = Object.values(groups).map((group) => {
    const connected = group
      .flatMap(({ connectedMs }) => connectedMs ?? [])
      .toSorted((a, b) => a - b)

    const recovery = group.map(({ recoveryMs }) => recoveryMs).toSorted((a, b) => a - b)

    return [
      group[0].cause,
      group[0].outcome,
      String(group.length),
      connected.length === 0 ? 'n/a' : browserDuration(percentile(connected, 0.5)),
      browserDuration(percentile(recovery, 0.5)),
      browserDuration(percentile(recovery, 0.95)),
      browserDuration(percentile(recovery, 1)),
    ]
  })

  return [
    '',
    'Browser workspace recoveries (disconnect detection to verified list, by server receipt)',
    ...table(['CAUSE', 'OUTCOME', 'REPORTS', 'CONNECTED P50', 'RECOVERY P50', 'P95', 'MAX'], rows),
  ]
}

const historyWrites = (writes: ReadonlyArray<SpanRecord>, windowMs: number) => {
  if (writes.length === 0) {
    return ['Persisted history writes', '  None recorded.']
  }

  const committed = writes.filter(({ status }) => status === 'Ok')
  const events = committed.reduce((sum, span) => sum + numberAttribute(span, 'eventCount'), 0)
  const latencies = committed.map(({ durationMs }) => durationMs).toSorted((a, b) => a - b)
  const p95 = committed.length === 0 ? 'n/a' : `${percentile(latencies, 0.95)} ms`
  const rate = windowMs > 0 ? `${((events * 1000) / windowMs).toFixed(2)} events/s` : 'n/a'
  const failed = writes.filter(({ status }) => status === 'Failed').length
  const interrupted = writes.length - committed.length - failed

  return [
    'Persisted history writes',
    `  Commit latency p95  ${p95}`,
    `  Committed events    ${events} (${rate})`,
    `  Write outcomes      ${committed.length} committed, ${failed} failed, ${interrupted} interrupted`,
  ]
}

const textAttribute = (span: SpanRecord, key: string) => String(span.attributes[key] ?? '-')

const exit = (span: SpanRecord) => {
  const signal = span.attributes['signal']

  return signal === undefined ? textAttribute(span, 'exitCode') : `signal ${signal}`
}

const cpuMs = (span: SpanRecord) =>
  numberAttribute(span, 'cpuUserMs') + numberAttribute(span, 'cpuSystemMs')

const commandTable = (
  title: string,
  commands: ReadonlyArray<SpanRecord>,
  rank: (span: SpanRecord) => number,
) => [
  title,
  ...table(
    ['CPU', 'PEAK RSS', 'EXIT', 'THREAD', 'TOOL CALL', 'CMD'],
    commands
      .toSorted((a, b) => rank(b) - rank(a))
      .slice(0, topCommandCount)
      .map((span) => [
        duration(cpuMs(span)),
        mebibytes(numberAttribute(span, 'largestPeakRssBytes')),
        exit(span),
        textAttribute(span, 'threadId'),
        textAttribute(span, 'toolCallId'),
        terminalCell(textAttribute(span, 'cmd')).slice(0, commandTextWidth),
      ]),
  ),
]

const max = (values: ReadonlyArray<number>) => values.reduce((a, b) => Math.max(a, b), 0)

const min = (values: ReadonlyArray<number>) => values.reduce((a, b) => Math.min(a, b), Infinity)

const childPeaks = (vitals: ReadonlyArray<VitalsRecord>) =>
  childGroups.flatMap((group) => {
    const peak = max(
      vitals.map(({ children }) =>
        children
          .filter((child) => child.group === group)
          .reduce((sum, child) => sum + child.rssBytes, 0),
      ),
    )

    return peak > 0 ? [`${group} ${mebibytes(peak)}`] : []
  })

const vitalsSummary = (vitals: ReadonlyArray<VitalsRecord>, stalls: number) => {
  const first = vitals[0]
  const last = vitals.at(-1)

  if (first === undefined || last === undefined) {
    return ['Server vitals', '  No samples.']
  }

  const children = childPeaks(vitals)

  return [
    `Server vitals (${vitals.length} ${vitals.length === 1 ? 'sample' : 'samples'})`,
    `  RSS        first ${mebibytes(first.rssBytes)}, last ${mebibytes(last.rssBytes)}, max ${mebibytes(max(vitals.map(({ rssBytes }) => rssBytes)))}`,
    `  Heap used  first ${mebibytes(first.heapUsedBytes)}, last ${mebibytes(last.heapUsedBytes)}`,
    `  CPU        max ${max(vitals.map(({ cpuPercent }) => cpuPercent))}%`,
    `  Load       max ${max(vitals.map(({ loadAverage }) => loadAverage)).toFixed(1)} on ${last.cpuCount} CPUs`,
    `  Loop lag   max ${duration(max(vitals.map(({ loopLagMaxMs }) => loopLagMaxMs)))}, ${stalls} ${stalls === 1 ? 'stall' : 'stalls'}`,
    `  Disk free  min ${gibibytes(min(vitals.map(({ diskFreeBytes }) => diskFreeBytes)))}`,
    `  Child RSS  ${children.length === 0 ? 'none' : children.join(', ')} (peak per group)`,
  ]
}

export const summarizeTrace = (
  file: string,
  lines: ReadonlyArray<string>,
  since: Option.Option<number>,
  recoveryLines: ReadonlyArray<string> = [],
) => {
  const content = lines.filter((line) => line.trim() !== '')
  const decoded = content.flatMap((line) => Option.toArray(decodeLine(line)))
  const skipped = content.length - decoded.length

  const cutoff = Option.getOrElse(since, () => -Infinity)

  const records = decoded.filter((record) => {
    const at =
      record._tag === 'Span' && record.name === historyWriteSpan
        ? recordEnd(record)
        : recordTime(record)

    return at >= cutoff
  })

  const unreadable =
    skipped === 0 ? '' : `, ${skipped} unreadable ${skipped === 1 ? 'line' : 'lines'} skipped`

  const reports = recoveryLines
    .flatMap((line) => Option.toArray(decodeLine(line)))
    .filter(
      (record): record is SpanRecord =>
        record._tag === 'Span' &&
        record.name === workspaceRecoverySpan &&
        record.startedAt >= cutoff,
    )

  if (records.length === 0) {
    return [`No trace records in ${file}${unreadable}.`, ...workspaceRecoveries(reports)].join('\n')
  }

  const start = Math.max(cutoff, min(records.map(recordTime)))
  const end = max(records.map(recordEnd))
  const header = `${file} from ${new Date(start).toISOString()} to ${new Date(end).toISOString()}: ${records.length} records${unreadable}`

  const spans = records.filter((record) => record._tag === 'Span')
  const vitals = records.filter((record) => record._tag === 'Vitals')
  const commands = spans.filter(({ name }) => name === commandProcessSpan)
  const tokens = tokenTables(spans.filter(({ name }) => name === modelResponseSpan))

  return [
    header,
    '',
    ...spanTable(spans.filter(({ name }) => name !== workspaceRecoverySpan)),
    ...workspaceRecoveries([
      ...spans.filter(({ name }) => name === workspaceRecoverySpan),
      ...reports,
    ]),
    '',
    'Tokens by model',
    ...table(tokens.models.header, tokens.models.rows),
    '',
    'Threads by prompt tokens',
    ...table(tokens.threads.header, tokens.threads.rows),
    '',
    ...commandTable('Command processes by CPU time', commands, cpuMs),
    '',
    ...commandTable('Command processes by peak RSS', commands, (span) =>
      numberAttribute(span, 'largestPeakRssBytes'),
    ),
    '',
    ...vitalsSummary(vitals, spans.filter(({ name }) => name === serverStallSpan).length),
    '',
    ...historyWrites(
      spans.filter(({ name }) => name === historyWriteSpan),
      end - start,
    ),
  ].join('\n')
}
