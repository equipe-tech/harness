import { expect, test } from 'bun:test'

import type { TraceRecord } from '@harness/contracts/server-trace'
import { Option } from 'effect'

import { summarizeTrace } from './trace-summary.ts'

const start = 1_796_900_000_000
const mib = 1024 ** 2

const span = (
  name: string,
  startedAt: number,
  durationMs: number,
  attributes: Record<string, string | number | boolean> = {},
  status = 'Ok',
) => ({
  _tag: 'Span',
  name,
  traceId: 'trace',
  spanId: `${name}-${startedAt}`,
  startedAt,
  durationMs,
  status,
  attributes,
})

type VitalsFields = Omit<Extract<TraceRecord, { _tag: 'Vitals' }>, '_tag' | 'at' | 'cpuCount'>

const vitals = (at: number, fields: VitalsFields) => ({
  _tag: 'Vitals',
  at,
  cpuCount: 10,
  ...fields,
})

const fixture = [
  span('ToolPipeline.call', start - 7_200_000, 50),
  vitals(start, {
    rssBytes: 100 * mib,
    heapUsedBytes: 20 * mib,
    cpuPercent: 2.5,
    loopLagMaxMs: 12,
    loadAverage: 3.2,
    diskFreeBytes: 5 * 1024 * mib,
    children: [
      { pid: 10, group: 'provider', processCount: 1, rssBytes: 150 * mib, cpuPercent: 1 },
      { pid: 11, group: 'inhibitor', processCount: 1, rssBytes: 1 * mib, cpuPercent: 0 },
    ],
  }),
  span('Model.response', start + 500, 4000),
  span('ToolPipeline.call', start + 1000, 100),
  span('ToolPipeline.call', start + 2000, 300, {}, 'Failed'),
  span('Command.process', start + 3000, 2500, {
    threadId: 'thread-a',
    toolCallId: 'call-1',
    cmd: 'bun -e\u001b[2J\n  "spin"\u202e',
    exitCode: 0,
    cpuUserMs: 2000,
    cpuSystemMs: 100,
    largestPeakRssBytes: 50 * mib,
  }),
  span(
    'Command.process',
    start + 4000,
    800,
    {
      threadId: 'thread-b',
      toolCallId: 'call-2',
      cmd: 'bun -e "alloc"',
      signal: 9,
      cpuUserMs: 300,
      cpuSystemMs: 50,
      largestPeakRssBytes: 210 * mib,
    },
    'Failed',
  ),
  span('Server.stall', start + 10_000, 2500),
  vitals(start + 30_000, {
    rssBytes: 180 * mib,
    heapUsedBytes: 40 * mib,
    cpuPercent: 40.5,
    loopLagMaxMs: 2500,
    loadAverage: 6.8,
    diskFreeBytes: 4.5 * 1024 * mib,
    children: [
      { pid: 20, group: 'command', processCount: 3, rssBytes: 200 * mib, cpuPercent: 90 },
      { pid: 21, group: 'command', processCount: 1, rssBytes: 60 * mib, cpuPercent: 5 },
      { pid: 10, group: 'provider', processCount: 1, rssBytes: 160 * mib, cpuPercent: 2 },
    ],
  }),
].map((record) => JSON.stringify(record))

test('summarizes spans, command processes, and vitals within the window', () => {
  const summary = summarizeTrace(
    '/tmp/threads.sqlite.trace.ndjson',
    [
      ...fixture.slice(0, 5),
      'not a trace record',
      JSON.stringify({ _tag: 'Heartbeat', at: start + 100 }),
      ...fixture.slice(5),
      '',
    ],
    Option.some(start - 3_600_000),
  )

  expect(summary).toBe(
    [
      '/tmp/threads.sqlite.trace.ndjson from 2026-12-10T10:53:20.000Z to 2026-12-10T10:53:50.000Z: 8 records, 2 unreadable lines skipped',
      '',
      'Spans',
      '  NAME               COUNT  FAILED  P50     P95     MAX',
      '  Command.process    2      1       800 ms  2.5 s   2.5 s',
      '  Model.response     1      0       4.0 s   4.0 s   4.0 s',
      '  Server.stall       1      0       2.5 s   2.5 s   2.5 s',
      '  ToolPipeline.call  2      1       100 ms  300 ms  300 ms',
      '',
      'Tokens by model',
      '  None.',
      '',
      'Threads by prompt tokens',
      '  None.',
      '',
      'Command processes by CPU time',
      '  CPU     PEAK RSS  EXIT      THREAD    TOOL CALL  CMD',
      '  2.1 s   50 MiB    0         thread-a  call-1     bun -e [2J "spin"',
      '  350 ms  210 MiB   signal 9  thread-b  call-2     bun -e "alloc"',
      '',
      'Command processes by peak RSS',
      '  CPU     PEAK RSS  EXIT      THREAD    TOOL CALL  CMD',
      '  350 ms  210 MiB   signal 9  thread-b  call-2     bun -e "alloc"',
      '  2.1 s   50 MiB    0         thread-a  call-1     bun -e [2J "spin"',
      '',
      'Server vitals (2 samples)',
      '  RSS        first 100 MiB, last 180 MiB, max 180 MiB',
      '  Heap used  first 20 MiB, last 40 MiB',
      '  CPU        max 40.5%',
      '  Load       max 6.8 on 10 CPUs',
      '  Loop lag   max 2.5 s, 1 stall',
      '  Disk free  min 4.5 GiB',
      '  Child RSS  command 260 MiB, provider 160 MiB, inhibitor 1 MiB (peak per group)',
      '',
      'Persisted history writes',
      '  None recorded.',
    ].join('\n'),
  )
})

test('groups only valid browser reports by receipt, never treating server spans as outage time', () => {
  const report = {
    cause: 'SocketCloseError',
    outcome: 'Delta',
    recoveryMs: 4300,
    connectedMs: 13_000,
  }

  const snapshot = { cause: 'SocketCloseError', outcome: 'Snapshot', recoveryMs: 2100 }

  const records = [
    span('Browser.workspaceRecovery', start - 1, 50, report),
    span('Browser.workspaceRecovery', start, 0.1, report),
    span('Browser.workspaceRecovery', start + 1, 2, { ...report, recoveryMs: 7900 }),
    span('Browser.workspaceRecovery', start + 2, 1, { ...report, cause: 'private reason' }),
    span('Browser.workspaceRecovery', start + 3, 1, { ...report, recoveryMs: -1 }),
    span('Browser.workspaceRecovery', start + 4, 1, { ...report, outcome: 'private outcome' }),
    span('Browser.workspaceRecovery', start + 5, 1, {
      cause: 'StreamEnded',
      outcome: 'Snapshot',
      recoveryMs: 604_800_000,
    }),
    span('Browser.workspaceRecovery', start + 6, 1, snapshot),
    span('Browser.workspaceRecovery', start + 7, 1, { ...snapshot, connectedMs: 9000 }),
    span('Browser.workspaceRecovery', start + 8, 1, { ...snapshot, connectedMs: 0 }),
    span('Browser.workspaceRecovery', start + 9, 1, snapshot),
    span('Browser.workspaceRecovery', start + 10, 1, { ...snapshot, connectedMs: 3000 }),
    span('Browser.workspaceRecovery', start + 11, 1, { ...snapshot, connectedMs: 6000 }),
  ]

  const summary = summarizeTrace(
    'trace',
    records.map((record) => JSON.stringify(record)),
    Option.some(start),
  )

  expect(summary).toContain('to 2026-12-10T10:53:20.012Z: 12 records')
  expect(summary).not.toContain('Browser.workspaceRecovery')
  expect(summary).not.toContain('private')

  expect(
    summary
      .split('\n')
      .slice(7, 10)
      .map((line) => line.split(/\s{2,}/u).slice(1)),
  ).toEqual([
    ['SocketCloseError', 'Delta', '2', '13000 ms', '4300 ms', '7900 ms', '7900 ms'],
    ['StreamEnded', 'Snapshot', '1', 'n/a', '>=7 days', '>=7 days', '>=7 days'],
    ['SocketCloseError', 'Snapshot', '6', '3000 ms', '2100 ms', '2100 ms', '2100 ms'],
  ])
})

test('counts committed events over the observed window and takes p95 per successful write', () => {
  const records = [
    span('ThreadStore.write', start - 1000, 1, { eventCount: 900 }),
    span('ThreadStore.write', start - 1, 2, { eventCount: 1 }),
    ...Array.from({ length: 19 }, (_, n) =>
      span('ThreadStore.write', start + n * 10, 0.375, { eventCount: 3 }),
    ),
    span('ThreadStore.write', start + 1000, 20, { eventCount: 100 }, 'Failed'),
    span('ThreadStore.write', start + 1100, 10, { eventCount: 50 }, 'Interrupted'),
    span('Model.response', start + 4000, 6000),
  ]

  const summary = summarizeTrace(
    'trace',
    records.map((record) => JSON.stringify(record)),
    Option.some(start),
  )

  expect(summary.split('\n').slice(-3)).toEqual([
    '  Commit latency p95  0.375 ms',
    '  Committed events    58 (5.80 events/s)',
    '  Write outcomes      20 committed, 1 failed, 1 interrupted',
  ])
})

test('does not invent a latency or event rate for a lone instantaneous failed write', () => {
  const failed = span('ThreadStore.write', start, 0, { eventCount: 10 }, 'Failed')
  const summary = summarizeTrace('trace', [JSON.stringify(failed)], Option.none())

  expect(summary.split('\n').slice(-3)).toEqual([
    '  Commit latency p95  n/a',
    '  Committed events    0 (n/a)',
    '  Write outcomes      0 committed, 1 failed, 0 interrupted',
  ])
})

const response = (
  threadId: string,
  model: string,
  startedAt: number,
  [input, cacheRead, cacheWrite, output]: readonly [number, number, number, number],
  cacheWriteOneHour?: number,
) =>
  span('Model.response', startedAt, 1000, {
    threadId,
    model,
    outcome: 'Ended',
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens: output,
    ...(cacheWriteOneHour !== undefined && { cacheWriteOneHourTokens: cacheWriteOneHour }),
  })

test('totals tokens by model and thread, with cache writes beyond prompt growth', () => {
  const summary = summarizeTrace(
    '/tmp/threads.sqlite.trace.ndjson',
    [
      response('thread-a', 'claude-opus', start, [1000, 0, 9000, 100], 9000),
      response('thread-b', 'gpt-sol', start + 500, [3000, 1000, 0, 40]),
      response('thread-a', 'claude-opus', start + 1000, [10, 10_000, 2000, 50], 2000),
      response('thread-a', 'claude-opus', start + 2000, [5, 0, 11_000, 20], 0),
      span('Model.response', start + 3000, 1000, { threadId: 'thread-a', outcome: 'Unfinished' }),
    ].map((record) => JSON.stringify(record)),
    Option.none(),
  )

  expect(summary.split('\n').slice(6, 15)).toEqual([
    'Tokens by model',
    '  MODEL        RESPONSES  PROMPT  CACHE READ  CACHE WRITE  1H WRITE  UNCACHED  OUTPUT  HIT    REWRITTEN',
    '  claude-opus  3          33.0k   10.0k       22.0k        11.0k     1.0k      170     30.3%  11.0k',
    '  gpt-sol      1          4.0k    1.0k        0            -         3.0k      40      25.0%  0',
    '',
    'Threads by prompt tokens',
    '  THREAD    RESPONSES  PROMPT  MAX PROMPT  HIT    REWRITTEN',
    '  thread-a  3          33.0k   12.0k       30.3%  11.0k',
    '  thread-b  1          4.0k    4.0k        25.0%  0',
  ])
})

test('separate browser reports cannot stretch the server write window or inject diagnostics', () => {
  const report = { cause: 'PingTimeout', outcome: 'Snapshot', recoveryMs: 123 }

  const reports = [
    span('Browser.workspaceRecovery', start - 1, 1, report),
    span('Browser.workspaceRecovery', start + 90_000, 0, report),
    span('ThreadStore.write', start + 95_000, 1, { eventCount: 900 }),
  ].map((record) => JSON.stringify(record))

  const summary = summarizeTrace(
    'trace',
    [JSON.stringify(span('ThreadStore.write', start, 1000, { eventCount: 3 }))],
    Option.some(start),
    reports,
  )

  expect(summary).toContain('Committed events    3 (3.00 events/s)')
  expect(summary).toContain('to 2026-12-10T10:53:21.000Z: 1 records')

  const alone = summarizeTrace('trace', [], Option.some(start), reports)

  for (const text of [summary, alone]) {
    expect(
      text
        .split('\n')
        .find((line) => line.includes('PingTimeout'))
        ?.trim()
        .split(/\s{2,}/u),
    ).toEqual(['PingTimeout', 'Snapshot', '1', 'n/a', '123 ms', '123 ms', '123 ms'])
  }
})
