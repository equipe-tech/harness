import { estimateContext } from '@harness/agent-loop/history-compaction'
import type { ModelCapability } from '@harness/agent-loop/model-provider'
import type { ToolDefinition } from '@harness/agent-loop/tool-registry'
import type { Quota } from '@harness/contracts/provider-quota'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

export type MeterSources = {
  readonly models: ReadonlyArray<ModelCapability>
  readonly tools: Readonly<Record<'code' | 'direct', ReadonlyArray<ToolDefinition>>>
  readonly currentCodexAccount: Effect.Effect<string | undefined>
}

export const noMeterSources: MeterSources = {
  models: [],
  tools: { code: [], direct: [] },
  currentCodexAccount: Effect.succeed(undefined),
}

export const modelProvider = ({ models }: MeterSources, model: string) =>
  models.find(({ id }) => id === model)?.provider ??
  (model.startsWith('claude-') ? 'Claude' : 'Codex')

export const contextPercent = (
  row: {
    readonly model: string
    readonly systemPrompt: string | null
    readonly toolMode: 'code' | 'direct' | null
  },
  history: ReadonlyArray<ThreadEvent>,
  sources: MeterSources,
) => {
  const model = sources.models.find(({ id }) => id === row.model)

  if (
    !model ||
    row.systemPrompt === null ||
    !row.toolMode ||
    !history.some(({ _tag }) => _tag === 'ResponseEnded')
  ) {
    return undefined
  }

  const { tokens } = estimateContext({
    events: history,
    model,
    systemPrompt: row.systemPrompt,
    tools: sources.tools[row.toolMode],
  })

  return Math.min(100, Math.round((tokens * 100) / model.contextWindow))
}

export const metersFor = (context: number | undefined, quota: Quota | undefined) =>
  context === undefined && !quota
    ? {}
    : {
        meters: { ...(context !== undefined && { context }), ...(quota && { quota }) },
      }

export const sameQuota = (left: Quota | undefined, right: Quota | undefined) =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.usedPercent === right.usedPercent &&
    left.window === right.window &&
    left.resetsAt === right.resetsAt &&
    left.observedAt === right.observedAt)
