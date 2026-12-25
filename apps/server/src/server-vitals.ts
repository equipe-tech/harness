import { statfs } from 'node:fs/promises'
import { availableParallelism, loadavg } from 'node:os'
import { basename } from 'node:path'

import { commandProcessSpan, serverStallSpan } from '@harness/contracts/server-trace'
import type { ChildGroup, ChildUsage, TraceRecord } from '@harness/contracts/server-trace'
import { Clock, Effect } from 'effect'
import type { Duration, Tracer } from 'effect'

type VitalsLimits = {
  readonly interval: Duration.Input
  readonly tickMs: number
  readonly stallMs: number
}

type ProcessRow = {
  readonly pid: number
  readonly ppid: number
  readonly rssBytes: number
  readonly cpuPercent: number
  readonly name: string
}

const serverVitalsLimits: VitalsLimits = { interval: '30 seconds', tickMs: 100, stallMs: 2000 }

const lowDiskBytes = 1024 ** 3

export const cpuPercent = (used: NodeJS.CpuUsage, elapsedMs: number) =>
  elapsedMs > 0 ? Math.round((used.user + used.system) / elapsedMs) / 10 : 0

const namedGroups = new Map<string, ChildGroup>([
  ['claude', 'provider'],
  ['codex', 'provider'],
  ['caffeinate', 'inhibitor'],
  ['systemd-inhibit', 'inhibitor'],
])

const parseProcessRow = (line: string): ReadonlyArray<ProcessRow> => {
  const [pid, ppid, rss, cpu, ...command] = line.trim().split(/\s+/)

  return pid === undefined || ppid === undefined || rss === undefined || cpu === undefined
    ? []
    : [
        {
          pid: Number(pid),
          ppid: Number(ppid),
          rssBytes: Number(rss) * 1024,
          cpuPercent: Number(cpu),
          name: basename(command.join(' ')),
        },
      ]
}

const processTable = Effect.tryPromise(async () => {
  const ps = Bun.spawn(['ps', '-A', '-o', 'pid=,ppid=,rss=,pcpu=,comm='], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
  })

  const text = await ps.stdout.text()

  return text
    .split('\n')
    .flatMap(parseProcessRow)
    .filter(({ pid }) => pid !== ps.pid)
}).pipe(Effect.orElseSucceed((): ReadonlyArray<ProcessRow> => []))

const childUsage = (
  rows: ReadonlyArray<ProcessRow>,
  server: number,
  commands: ReadonlySet<number>,
): ReadonlyArray<ChildUsage> => {
  const byParent = Map.groupBy(rows, ({ ppid }) => ppid)

  const subtree = (root: ProcessRow): ReadonlyArray<ProcessRow> => [
    root,
    ...(byParent.get(root.pid) ?? []).flatMap(subtree),
  ]

  return (byParent.get(server) ?? []).map((root) => {
    const tree = subtree(root)

    return {
      pid: root.pid,
      group: commands.has(root.pid) ? 'command' : (namedGroups.get(root.name) ?? 'other'),
      processCount: tree.length,
      rssBytes: tree.reduce((sum, row) => sum + row.rssBytes, 0),
      cpuPercent: Math.round(tree.reduce((sum, row) => sum + row.cpuPercent, 0) * 10) / 10,
    }
  })
}

const commandPids = (spans: Iterable<Tracer.Span>) =>
  new Set(
    Array.from(spans).flatMap((span) => {
      const pid = span.name === commandProcessSpan ? span.attributes.get('pid') : undefined

      return typeof pid === 'number' ? [pid] : []
    }),
  )

const writeStall = (write: (record: TraceRecord) => void, lagMs: number) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const traceId = crypto.randomUUID().replaceAll('-', '')
    const memory = process.memoryUsage()

    write({
      _tag: 'Span',
      name: serverStallSpan,
      traceId,
      spanId: traceId.slice(0, 16),
      startedAt: Math.round(now - lagMs),
      durationMs: Math.round(lagMs),
      status: 'Ok',
      attributes: {
        lagMs: Math.round(lagMs),
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        loadAverage: loadavg()[0] ?? 0,
      },
    })
  })

export const diskFree = (directory: string) =>
  Effect.tryPromise(() => statfs(directory)).pipe(Effect.map(({ bavail, bsize }) => bavail * bsize))

export const watchServerVitals = (
  trace: {
    readonly write: (record: TraceRecord) => void
    readonly openSpans: () => Iterable<Tracer.Span>
  },
  directory: string,
  limits = serverVitalsLimits,
) =>
  Effect.gen(function* () {
    let loopLagMaxMs = 0
    let lowDisk = false
    let cpu = process.cpuUsage()
    let sampledAt = performance.now()

    const probe = Effect.gen(function* () {
      const before = performance.now()

      yield* Effect.sleep(limits.tickMs)

      const lagMs = Math.max(0, performance.now() - before - limits.tickMs)

      loopLagMaxMs = Math.max(loopLagMaxMs, lagMs)

      if (lagMs > limits.stallMs) {
        yield* writeStall(trace.write, lagMs)
      }
    })

    const warnOnLowDisk = (freeBytes: number) => {
      const low = freeBytes < lowDiskBytes
      const warn = low && !lowDisk

      lowDisk = low

      return warn
        ? Effect.logWarning(`The Harness database volume has ${freeBytes} bytes free.`)
        : Effect.void
    }

    const sample = Effect.gen(function* () {
      const diskFreeBytes = yield* diskFree(directory)
      const rows = yield* processTable
      const at = yield* Clock.currentTimeMillis
      const used = process.cpuUsage(cpu)
      const now = performance.now()
      const memory = process.memoryUsage()

      cpu = process.cpuUsage()

      trace.write({
        _tag: 'Vitals',
        at,
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        cpuPercent: cpuPercent(used, now - sampledAt),
        loopLagMaxMs: Math.round(loopLagMaxMs),
        loadAverage: loadavg()[0] ?? 0,
        cpuCount: availableParallelism(),
        diskFreeBytes,
        children: childUsage(rows, process.pid, commandPids(trace.openSpans())),
      })

      sampledAt = now

      loopLagMaxMs = 0

      yield* warnOnLowDisk(diskFreeBytes)
    })

    yield* Effect.forkScoped(Effect.forever(probe))

    return yield* Effect.sleep(limits.interval).pipe(
      Effect.andThen(sample),
      Effect.catch((error) => Effect.logWarning('Could not sample server vitals.', { error })),
      Effect.forever,
    )
  }).pipe(Effect.scoped)
