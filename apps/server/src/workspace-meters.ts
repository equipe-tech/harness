import { compactionWindow, estimateContext } from '@harness/agent-loop/history-compaction'
import type { ModelCapability, ProviderAccount } from '@harness/agent-loop/model-provider'
import { readQuotaBatch } from '@harness/agent-loop/quota-ledger'
import { latestThreadAccount } from '@harness/agent-loop/thread-store'
import type { ToolDefinition } from '@harness/agent-loop/tool-registry'
import type { ThreadId } from '@harness/contracts/ids'
import { claudeModelFamily } from '@harness/contracts/provider-quota'
import type { Quota } from '@harness/contracts/provider-quota'
import type { ThreadEvent } from '@harness/contracts/thread-event'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import type { SqlClient } from 'effect/sql'

export type MeterSources = {
  readonly models: ReadonlyArray<ModelCapability>
  readonly tools: {
    readonly hasRecall?: boolean
    readonly coordinator: ReadonlyArray<ToolDefinition>
    readonly worker: ReadonlyArray<ToolDefinition>
  }
  readonly accounts: Effect.Effect<ReadonlyArray<ProviderAccount>>
  readonly quotaChanges?: {
    readonly expires: (deadline: number) => void
    readonly retry: () => void
  }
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
    hasRecall: sources.tools.hasRecall ?? false,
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

const defaultQuota = Effect.fnUntraced(function* (
  readWindow: Effect.Success<ReturnType<typeof readQuotaBatch>>,
  provider: ThreadSummary['provider'],
  listed: ReadonlyArray<string>,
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
  const read = yield* readQuotaBatch(sql, ids.length)

  const readWindow: typeof read = (target) =>
    read(target).pipe(
      Effect.map((quota) => {
        if (quota) {
          sources.quotaChanges?.expires(quota.resetsAt)
        }

        return quota
      }),
    )

  const accounts = yield* Effect.cached(sources.accounts)

  const bindings = yield* Effect.cached(
    sql<{ readonly id: ThreadId; readonly account: string | null }>`
      SELECT item.value AS id, ${latestThreadAccount(sql, sql`item.value`)} AS account
      FROM json_each(${JSON.stringify(ids)}) item
    `.pipe(Effect.map((rows) => new Map(rows.map(({ id, account }) => [id, account])))),
  )

  return Effect.fnUntraced(
    function* (
      provider: ThreadSummary['provider'],
      id?: ThreadId,
      preferred?: string | null,
      model?: string,
    ) {
      const listed = (yield* accounts)
        .filter((account) => account.provider === provider)
        .map(({ id: account }) => account)

      if (listed.length === 0) {
        return provider === 'Claude' ? yield* readWindow({ provider, model }) : undefined
      }

      const bound = id ? (yield* bindings).get(id) : undefined

      const chosen = [bound, preferred].find(
        (candidate): candidate is string =>
          typeof candidate === 'string' && listed.includes(candidate),
      )

      return chosen !== undefined
        ? yield* readWindow({ provider, account: chosen, model })
        : yield* defaultQuota(readWindow, provider, listed, model)
    },
    Effect.orElseSucceed(() => {
      sources.quotaChanges?.retry()

      return undefined
    }),
  )
})
