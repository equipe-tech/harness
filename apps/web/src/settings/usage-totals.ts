import type { ProviderName } from '@harness/contracts/provider-account'
import type { UsageEntry, UsageReport, UsageTokens } from '@harness/contracts/usage-report'
import { Array as Arr, Schema } from 'effect'

export const UsageMetric = Schema.Literals(['Tokens', 'Cost'])

export type UsageMetric = typeof UsageMetric.Type

export const UsageView = Schema.Literals(['Cost', 'Tokens', 'Limits'])

export type UsageView = typeof UsageView.Type

export const UsageOrigin = Schema.Literals(['All', 'Harness', 'Other apps'])

export type UsageOrigin = typeof UsageOrigin.Type

export const UsageGrouping = Schema.Literals(['Model', 'Time', 'Project'])

export type UsageGrouping = typeof UsageGrouping.Type

const usageProviders: ReadonlyArray<ProviderName> = ['Claude', 'Codex']

const fromOrigin = (origin: UsageOrigin) => (row: { readonly source: UsageEntry['source'] }) =>
  origin === 'All' || (row.source === 'Harness') === (origin === 'Harness')

export const originReport = (report: UsageReport, origin: UsageOrigin): UsageReport => ({
  ...report,
  entries: report.entries.filter(fromOrigin(origin)),
  sessions: report.sessions.filter(fromOrigin(origin)),
})

const kinds = ['input', 'cacheRead', 'cacheWrite', 'output'] as const

const kindLabels: Record<keyof UsageTokens, string> = {
  input: 'Input',
  cacheRead: 'Cache read',
  cacheWrite: 'Cache write',
  output: 'Output',
}

const amounts = (entry: UsageEntry, metric: UsageMetric): UsageTokens | undefined =>
  metric === 'Tokens' ? entry.tokens : entry.cost

const entryValue = (entry: UsageEntry, metric: UsageMetric) => {
  const values = amounts(entry, metric)

  return values === undefined ? 0 : kinds.reduce((sum, kind) => sum + values[kind], 0)
}

const sumOf = <A>(items: ReadonlyArray<A>, read: (item: A) => number) =>
  items.reduce((sum, item) => sum + read(item), 0)

const total = (entries: ReadonlyArray<UsageEntry>, metric: UsageMetric) =>
  sumOf(entries, (entry) => entryValue(entry, metric))

const part = (value: number, whole: number) => (whole > 0 ? value / whole : 0)

export const usageSummary = ({ entries, sessions }: UsageReport, metric: UsageMetric) => {
  const all = total(entries, metric)
  const cached = sumOf(entries, ({ tokens }) => tokens.cacheRead)
  const prompt = sumOf(entries, ({ tokens }) => tokens.input + tokens.cacheRead + tokens.cacheWrite)

  return {
    total: all,
    sessions: sumOf(sessions, ({ count }) => count),
    cached: part(cached, prompt),
    providers: usageProviders
      .flatMap((provider) => {
        const own = entries.filter((entry) => entry.provider === provider)
        const value = total(own, metric)

        return total(own, 'Tokens') === 0
          ? []
          : [
              {
                provider,
                value,
                share: part(value, all),
                sessions: sumOf(sessions, ({ providers, count }) =>
                  providers.includes(provider) ? count : 0,
                ),
              },
            ]
      })
      .toSorted((left, right) => right.value - left.value),
  }
}

export type UsageSummary = ReturnType<typeof usageSummary>

export const usageKinds = (entries: ReadonlyArray<UsageEntry>, metric: UsageMetric) => {
  const all = total(entries, metric)

  return kinds.map((kind) => {
    const value = sumOf(entries, (entry) => amounts(entry, metric)?.[kind] ?? 0)

    return { kind, label: kindLabels[kind], value, share: part(value, all) }
  })
}

export type UsageKind = ReturnType<typeof usageKinds>[number]

export const usageColumns = (
  entries: ReadonlyArray<UsageEntry>,
  slots: number,
  providers: ReadonlyArray<ProviderName>,
  metric: UsageMetric,
): ReadonlyArray<ReadonlyArray<number>> => {
  const columns = Arr.makeBy(slots, () => providers.map(() => 0))

  for (const entry of entries) {
    const column = columns[entry.slot]
    const index = providers.indexOf(entry.provider)

    if (column !== undefined && index >= 0) {
      column[index] = (column[index] ?? 0) + entryValue(entry, metric)
    }
  }

  return columns
}

const minorShare = 0.01

export const usageBreakdown = (
  entries: ReadonlyArray<UsageEntry>,
  grouping: Exclude<UsageGrouping, 'Time'>,
  metric: UsageMetric,
) => {
  const whole = { Tokens: total(entries, 'Tokens'), Cost: total(entries, 'Cost') }

  const groups = Map.groupBy(entries, ({ provider, model, project, observer }) =>
    grouping === 'Model' ? `${provider}:${model}:${observer ? 'decisions' : 'work'}` : project,
  )

  return [...groups]
    .map(([id, rows]) => {
      const { provider, model, project, observer } = rows[0] ?? {}
      const modelName = observer ? `${model} · decisions` : model
      const tokens = total(rows, 'Tokens')
      const cost = total(rows, 'Cost')
      const value = metric === 'Tokens' ? tokens : cost

      return {
        id,
        name: grouping === 'Model' ? modelName : project?.split('/').findLast(Boolean),
        detail: grouping === 'Model' ? undefined : project,
        provider: grouping === 'Model' ? provider : undefined,
        tokens,
        cost: rows.some((row) => row.cost !== undefined) ? cost : undefined,
        value,
        share: part(value, whole[metric]),
        minor: part(tokens, whole.Tokens) < minorShare && part(cost, whole.Cost) < minorShare,
      }
    })
    .toSorted((left, right) => right.value - left.value || right.tokens - left.tokens)
}

export type UsageRow = ReturnType<typeof usageBreakdown>[number]

const modelsOf = (entries: ReadonlyArray<UsageEntry>) =>
  Arr.dedupe(entries.map(({ model }) => model)).join(', ')

export const priceNote = (entries: ReadonlyArray<UsageEntry>) => {
  const missing = modelsOf(entries.filter(({ cost }) => cost === undefined))
  const partial = modelsOf(entries.filter(({ partialCost }) => partialCost))

  const notes = [
    ...(missing === '' ? [] : [`Not in the total: ${missing}. No public price.`]),
    ...(partial === ''
      ? []
      : [`Partly in the total: ${partial}. Some prompt sizes have no public price.`]),
  ]

  return notes.length > 0 ? notes.join(' ') : undefined
}

const tokenFormat = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumSignificantDigits: 3,
})

const costFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

const largeCost = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  notation: 'compact',
  maximumSignificantDigits: 3,
})

const countFormat = new Intl.NumberFormat('en-US')

const percentFormat = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 1,
})

export const usageCount = (value: number) => countFormat.format(value)

export const usagePercent = (value: number) =>
  value > 0 && value < 0.001 ? '<0.1%' : percentFormat.format(value)

export const usageAmount = (value: number, metric: UsageMetric) =>
  metric === 'Tokens'
    ? tokenFormat.format(value)
    : (value >= 10_000 ? largeCost : costFormat).format(value)
