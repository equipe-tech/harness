import { expect, test } from 'bun:test'
import { join } from 'node:path'

import type { ServerStatus } from '@harness/contracts/server-status'
import { Effect, Fiber, FileSystem, Layer } from 'effect'
import { TestClock } from 'effect/testing'

import { run } from './scenario.test-utils.ts'
import { ServerStatusReader } from './server-status.ts'
import type { VitalsRecord } from './server-trace.ts'
import { makeServerTrace } from './server-trace.ts'
import { ThreadExecution } from './thread-execution.ts'

const vitals: VitalsRecord = {
  _tag: 'Vitals',
  at: 1000,
  rssBytes: 1,
  heapUsedBytes: 1,
  cpuPercent: 12.5,
  loopLagMaxMs: 7,
  loadAverage: 0,
  cpuCount: 4,
  diskFreeBytes: 4096,
  children: [
    { pid: 4, group: 'command', processCount: 3, rssBytes: 4096, cpuPercent: 2 },
    { pid: 8, group: 'provider', processCount: 1, rssBytes: 1024, cpuPercent: 5 },
  ],
}

test('caches only the manager lookup and reports Service only for the current process', async () => {
  const result = await run(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const trace = yield* makeServerTrace(join(directory, 'trace.ndjson'))
      let manager: Pick<ServerStatus, 'pid' | 'startup'> = { pid: 0, startup: 'Unknown' }

      const inspect = Effect.sync(() => manager)

      const status = yield* ServerStatusReader.pipe(
        Effect.provide(
          ServerStatusReader.layer('Desktop', inspect, trace.latestVitals).pipe(
            Layer.provide(ThreadExecution.readOnly),
          ),
        ),
      )

      const read = status.read(9411)

      manager = { pid: process.pid + 1, startup: 'Enabled' }

      const first = yield* read

      manager = { pid: process.pid, startup: 'Disabled' }

      trace.write(vitals)

      yield* TestClock.adjust('1 second')

      const cached = yield* read

      yield* TestClock.adjust('10 seconds')

      return { first, cached, refreshed: yield* read }
    }).pipe(Effect.provide(TestClock.layer())),
  )

  expect(result.first).toMatchObject({
    mode: 'Desktop',
    startup: 'Enabled',
    pid: process.pid,
    diagnostics: null,
  })

  expect(result.cached).toMatchObject({
    mode: 'Desktop',
    startup: 'Enabled',
    cpuPercent: 12.5,
    diagnostics: {
      sampledAt: 1000,
      diskFreeBytes: 4096,
      loopLagMaxMs: 7,
      childProcesses: 4,
      childMemoryBytes: 5120,
    },
  })

  expect(result.refreshed).toMatchObject({ mode: 'Service', startup: 'Disabled' })
})

test('returns local diagnostics before the client deadline when the manager stalls', async () => {
  const result = await run(
    Effect.gen(function* () {
      const status = yield* ServerStatusReader

      const read = yield* status
        .read(9411)
        .pipe(Effect.timeout('4 seconds'), Effect.forkChild({ startImmediately: true }))

      yield* TestClock.adjust('4 seconds')

      return yield* Fiber.join(read)
    }).pipe(
      Effect.provide(ServerStatusReader.layer('Foreground', Effect.never, () => vitals)),
      Effect.updateService(ThreadExecution, (execution) => ({
        ...execution,
        activeRuns: Effect.succeed(3),
      })),
      Effect.provide(ThreadExecution.readOnly),
      Effect.provide(TestClock.layer()),
    ),
  )

  expect(result).toMatchObject({
    mode: 'Foreground',
    startup: 'Unknown',
    pid: process.pid,
    port: 9411,
    activeRuns: 3,
    cpuPercent: 12.5,
    diagnostics: { sampledAt: 1000, diskFreeBytes: 4096, childProcesses: 4 },
  })

  expect(result.memoryBytes).toBeGreaterThan(0)
})
