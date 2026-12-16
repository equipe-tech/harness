import { Schema } from 'effect'

export const serverTraceFile = (database: string) => `${database}.trace.ndjson`

export const recoveryTraceFile = (file: string) => `${file}.recoveries`

export const rotatedTraceFile = (file: string) => `${file}.1`

export const commandProcessSpan = 'Command.process'

export const historyWriteSpan = 'ThreadStore.write'

export const serverStallSpan = 'Server.stall'

export const workspaceRecoverySpan = 'Browser.workspaceRecovery'

export const workspaceDurationLimitMs = 604_800_000

const WorkspaceDuration = Schema.Natural.check(Schema.isLessThanOrEqualTo(workspaceDurationLimitMs))

export const WorkspaceRecovery = Schema.Struct({
  cause: Schema.Literals([
    'PingTimeout',
    'SocketCloseError',
    'SocketOpenError',
    'SocketReadError',
    'SocketWriteError',
    'SocketUpgradeError',
    'RpcClientDefect',
    'Unavailable',
    'StreamEnded',
    'InvalidFrame',
    'Other',
  ]),
  outcome: Schema.Literals(['Snapshot', 'Delta', 'Synchronized']),
  connectedMs: Schema.optionalKey(WorkspaceDuration),
  recoveryMs: WorkspaceDuration,
})

export type WorkspaceRecovery = typeof WorkspaceRecovery.Type

export const modelResponseSpan = 'Model.response'

const SpanAttribute = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])

export type SpanAttribute = typeof SpanAttribute.Type

const ChildGroup = Schema.Literals(['command', 'provider', 'inhibitor', 'other'])

export type ChildGroup = typeof ChildGroup.Type

const ChildUsage = Schema.Struct({
  pid: Schema.Int,
  group: ChildGroup,
  processCount: Schema.Int,
  rssBytes: Schema.Number,
  cpuPercent: Schema.Number,
})

export type ChildUsage = typeof ChildUsage.Type

const TraceRecord = Schema.TaggedUnion({
  Span: {
    name: Schema.String,
    traceId: Schema.String,
    spanId: Schema.String,
    parentSpanId: Schema.optionalKey(Schema.String),
    startedAt: Schema.Number,
    durationMs: Schema.Number,
    status: Schema.Literals(['Ok', 'Failed', 'Interrupted']),
    attributes: Schema.Record(Schema.String, SpanAttribute),
  },
  Vitals: {
    at: Schema.Number,
    rssBytes: Schema.Number,
    heapUsedBytes: Schema.Number,
    cpuPercent: Schema.Number,
    loopLagMaxMs: Schema.Number,
    loadAverage: Schema.Number,
    cpuCount: Schema.Int,
    diskFreeBytes: Schema.Number,
    children: Schema.Array(ChildUsage),
  },
})

export type TraceRecord = typeof TraceRecord.Type

export type SpanRecord = Extract<TraceRecord, { readonly _tag: 'Span' }>

export const TraceLine = Schema.fromJsonString(TraceRecord)
