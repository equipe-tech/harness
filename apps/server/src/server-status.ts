import type { ServerStatus } from '@harness/contracts/server-status'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Context, Effect, Layer } from 'effect'

import type { VitalsRecord } from './server-trace.ts'
import { cpuPercent } from './server-vitals.ts'
import { ThreadExecution } from './thread-execution.ts'

export type LaunchMode = Exclude<ServerStatus['mode'], 'Service'>

type ManagerStatus = Pick<ServerStatus, 'pid' | 'startup'>

const diagnostics = (sample: VitalsRecord): ServerStatus['diagnostics'] => ({
  sampledAt: sample.at,
  diskFreeBytes: sample.diskFreeBytes,
  loopLagMaxMs: sample.loopLagMaxMs,
  childProcesses: sample.children.reduce((sum, child) => sum + child.processCount, 0),
  childMemoryBytes: sample.children.reduce((sum, child) => sum + child.rssBytes, 0),
})

export class ServerStatusReader extends Context.Service<
  ServerStatusReader,
  { readonly read: (port: number) => Effect.Effect<ServerStatus, WorkspaceError> }
>()('@harness/server/ServerStatusReader') {
  static readonly readOnly = Layer.succeed(ServerStatusReader, {
    read: () => Effect.fail(new WorkspaceError({ reason: 'ReadOnly' })),
  })

  static readonly layer = (
    mode: LaunchMode,
    inspect: Effect.Effect<ManagerStatus>,
    latestVitals: () => VitalsRecord | undefined,
  ) =>
    Layer.effect(
      ServerStatusReader,
      Effect.gen(function* () {
        const execution = yield* ThreadExecution

        const manager = yield* inspect.pipe(
          Effect.timeoutOrElse({
            duration: '1 second',
            orElse: () => Effect.succeed<ManagerStatus>({ pid: 0, startup: 'Unknown' }),
          }),
          Effect.cachedWithTTL('5 seconds'),
        )

        const read = Effect.fnUntraced(function* (port: number) {
          const { pid, startup } = yield* manager
          const activeRuns = yield* execution.activeRuns
          const sample = latestVitals()
          const memory = process.memoryUsage()
          const uptime = process.uptime()

          return {
            mode: pid === process.pid ? 'Service' : mode,
            startup,
            pid: process.pid,
            port,
            uptimeSeconds: Math.floor(uptime),
            activeRuns,
            memoryBytes: memory.rss,
            heapBytes: memory.heapUsed,
            cpuPercent: sample?.cpuPercent ?? cpuPercent(process.cpuUsage(), uptime * 1000),
            diagnostics: sample === undefined ? null : diagnostics(sample),
          } satisfies ServerStatus
        })

        return { read }
      }),
    )
}
