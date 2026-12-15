import { compactionWindow, estimateContext } from '@harness/agent-loop/history-compaction'
import type { ModelCapability, ProviderAccount } from '@harness/agent-loop/model-provider'
import type { ToolDefinition } from '@harness/agent-loop/tool-registry'
import { claudeModelFamily } from '@harness/contracts/provider-quota'
import type { Quota } from '@harness/contracts/provider-quota'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import { Effect } from 'effect'

export type MeterSources = {
  readonly models: ReadonlyArray<ModelCapability>
  readonly tools: Readonly<Record<'coordinator' | 'worker', ReadonlyArray<ToolDefinition>>>
  readonly accounts: Effect.Effect<ReadonlyArray<ProviderAccount>>
}

export const noMeterSources: MeterSources = {
  models: [],
  tools: { coordinator: [], worker: [] },
  accounts: Effect.succeed([]),
}

export const modelProvider = ({ models }: MeterSources, model: string) =>
  models.find(({ id }) => id === model)?.provider ??
  (model.startsWith('claude-') || model === 'default' || claudeModelFamily(model) !== undefined
    ? 'Claude'
    : 'Codex')

export const contextMeter = (
  row: {
    readonly model: string
    readonly systemPrompt: string | null
    readonly coordinator: string | null
  },
  history: ReadonlyArray<ThreadEvent>,
  sources: MeterSources,
) => {
  const model = sources.models.find(({ id }) => id === row.model)

  if (
    !model ||
    row.systemPrompt === null ||
    !history.some(({ _tag }) => _tag === 'ResponseEnded')
  ) {
    return undefined
  }

  const { tokens } = estimateContext({
    events: history,
    model,
    systemPrompt: row.systemPrompt,
    tools: sources.tools[row.coordinator === null ? 'coordinator' : 'worker'],
  })

  const window = compactionWindow(model)

  return {
    context: Math.min(100, Math.round((tokens * 100) / window)),
    contextSize: { tokens, window },
  }
}

export const metersFor = (context: ReturnType<typeof contextMeter>, quota: Quota | undefined) =>
  context === undefined && !quota
    ? {}
    : {
        meters: { ...context, ...(quota && { quota }) },
      }
