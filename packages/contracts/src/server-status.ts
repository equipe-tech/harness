import { Schema } from 'effect'

export const ServerStatus = Schema.Struct({
  mode: Schema.Literals(['Desktop', 'Foreground', 'Service']),
  startup: Schema.Literals(['Enabled', 'Disabled', 'Unknown', 'Unsupported']),
  pid: Schema.Int,
  port: Schema.Int,
  uptimeSeconds: Schema.Int,
  activeRuns: Schema.Int,
  memoryBytes: Schema.Number,
  heapBytes: Schema.Number,
  cpuPercent: Schema.Number,
  diagnostics: Schema.NullOr(
    Schema.Struct({
      sampledAt: Schema.Number,
      diskFreeBytes: Schema.Number,
      loopLagMaxMs: Schema.Number,
      childProcesses: Schema.Int,
      childMemoryBytes: Schema.Number,
    }),
  ),
})

export type ServerStatus = typeof ServerStatus.Type
