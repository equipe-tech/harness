import { approvedContext } from '@harness/agent-loop/context-memory'
import type { VisibleMemory } from '@harness/agent-loop/context-memory'
import { compactionWindow, estimateContext } from '@harness/agent-loop/history-compaction'
import type { EstimateInput } from '@harness/agent-loop/history-compaction'
import type { ModelCapability, ProviderAccount } from '@harness/agent-loop/model-provider'
import { readQuota, readQuotaBatch } from '@harness/agent-loop/quota-ledger'
import { latestThreadAccount } from '@harness/agent-loop/thread-store'
import { withDecide } from '@harness/agent-loop/tool-registry'
import type { ToolDefinition } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { claudeModelFamily } from '@harness/contracts/provider-quota'
import type { Quota } from '@harness/contracts/provider-quota'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Clock, Effect, Result } from 'effect'
import type { SqlClient } from 'effect/sql'

import { quotaAccounts } from './idle-thread-meters.ts'
import { isWorkerRow } from './worker-row.ts'

export type MeterSources = {
  readonly models: ReadonlyArray<ModelCapability>
  readonly tools: {
    readonly hasRecall?: boolean
    readonly decide?: ToolDefinition
    readonly coordinator: ReadonlyArray<ToolDefinition>
    readonly worker: ReadonlyArray<ToolDefinition>
    readonly readOnlyWorker: ReadonlyArray<ToolDefinition>
  }
  readonly accounts: Effect.Effect<ReadonlyArray<ProviderAccount>>
}

export const noMeterSources: MeterSources = {
  models: [],
  tools: { coordinator: [], worker: [], readOnlyWorker: [] },
  accounts: Effect.succeed([]),
}

export const modelProvider = ({ models }: MeterSources, model: string) =>
  models.find(({ id }) => id === model)?.provider ??
  (model.startsWith('claude-') || model === 'default' || claudeModelFamily(model) !== undefined
    ? 'Claude'
    : 'Codex')

type MeteredRow = {
  readonly model: string
  readonly systemPrompt: string | null
  readonly coordinator: string | null
  readonly sideAccess?: string | null
  readonly readOnly?: boolean | null
}

export const meteredModel = (
  row: MeteredRow,
  history: ReadonlyArray<ThreadEvent>,
  { models }: MeterSources,
) =>
  row.systemPrompt !== null && history.some(({ _tag }) => _tag === 'ResponseEnded')
    ? models.find(({ id }) => id === row.model)
    : undefined

export const memoryCharacters = (
  model: ModelCapability,
  { tools }: MeterSources,
  memory: VisibleMemory | undefined,
) => approvedContext(memory, compactionWindow(model), tools.hasRecall ?? false)?.characters ?? 0

export const offeredDecide = ({ tools }: MeterSources, memory: VisibleMemory | undefined) =>
  memory?.decisionAccess && tools.decide

const meteredTools = (row: MeteredRow, sources: MeterSources, memory?: VisibleMemory) => {
  const { tools } = sources

  if (!isWorkerRow(row)) {
    const decide = offeredDecide(sources, memory)

    return decide ? withDecide(decide)(tools.coordinator) : tools.coordinator
  }

  return row.readOnly ? tools.readOnlyWorker : tools.worker
}

export const contextMeter = (
  row: MeteredRow,
  history: ReadonlyArray<ThreadEvent>,
  sources: MeterSources,
  memory?: VisibleMemory,
  estimate: (source: EstimateInput) => { readonly tokens: number } = estimateContext,
) => {
  const model = meteredModel(row, history, sources)

  if (!model || row.systemPrompt === null) {
    return undefined
  }

  const window = compactionWindow(model)

  const { tokens } = estimate({
    events: history,
    model,
    systemPrompt: row.systemPrompt,
    hasRecall: sources.tools.hasRecall ?? false,
    memoryCharacters: memoryCharacters(model, sources, memory),
    tools: meteredTools(row, sources, memory),
  })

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

const defaultQuota = Effect.fnUntraced(function* (
  readWindow: Effect.Success<ReturnType<typeof readQuotaBatch>>,
  provider: ThreadSummary['provider'],
  listed: ReadonlySet<string>,
  model: string | undefined,
) {
  for (const account of listed) {
    const observed = yield* readWindow({ provider, account, model })

    if (observed === undefined || observed.usedPercent < 100) {
      return observed
    }
  }

  const [account] = listed

  return account === undefined ? undefined : yield* readWindow({ provider, account, model })
})

export const makeQuotaReader = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  sources: MeterSources,
  ids: ReadonlyArray<ThreadId>,
) {
  const targets = yield* Effect.cached(
    Effect.gen(function* () {
      const accounts = quotaAccounts(yield* sources.accounts)
      const capacity = accounts.Codex.ids.size + Math.max(1, accounts.Claude.ids.size)
      const read = ids.length > 1 ? yield* readQuotaBatch(sql, capacity) : readQuota(sql)

      return { accounts, read }
    }),
  )

  const bindings = yield* Effect.cached(
    sql<{ readonly id: ThreadId; readonly account: string | null }>`
      SELECT item.value AS id, ${latestThreadAccount(sql, sql`item.value`)} AS account
      FROM json_each(${JSON.stringify(ids)}) item
    `.pipe(Effect.map((rows) => new Map(rows.map(({ id, account }) => [id, account])))),
  )

  const select = Effect.fnUntraced(function* (
    readWindow: ReturnType<typeof readQuota>,
    listed: ReadonlySet<string>,
    provider: ThreadSummary['provider'],
    id?: ThreadId,
    preferred?: string | null,
    model?: string,
  ) {
    if (listed.size === 0) {
      return provider === 'Claude' ? yield* readWindow({ provider, model }) : undefined
    }

    const bound = id ? (yield* bindings).get(id) : undefined

    const chosen = [bound, preferred].find(
      (candidate): candidate is string => typeof candidate === 'string' && listed.has(candidate),
    )

    return chosen !== undefined
      ? yield* readWindow({ provider, account: chosen, model })
      : yield* defaultQuota(readWindow, provider, listed, model)
  })

  return Effect.fnUntraced(function* (
    provider: ThreadSummary['provider'],
    id?: ThreadId,
    preferred?: string | null,
    model?: string,
  ) {
    const { accounts, read } = yield* targets
    const listed = accounts[provider]
    const clock = yield* Clock.Clock
    let readAt = clock.currentTimeMillisUnsafe()
    let expiresAt = Infinity

    const readWindow: typeof read = (target) =>
      read(target).pipe(
        Effect.map((quota) => {
          readAt = Math.max(readAt, clock.currentTimeMillisUnsafe())

          if (quota) {
            expiresAt = Math.min(expiresAt, quota.resetsAt)
          }

          return quota
        }),
      )

    const selected = yield* Effect.result(
      select(readWindow, listed.ids, provider, id, preferred, model),
    )

    return {
      quota: Result.getOrUndefined(selected),
      quotaCheck: {
        provider,
        accounts: listed.order,
        readAt,
        expiresAt: Result.isFailure(selected) ? -Infinity : expiresAt,
      },
    }
  })
})
