import { Schema } from 'effect'

import { ProviderName } from './provider-account.ts'

export const UsageSource = Schema.Literals(['Harness', 'Outside'])

export type UsageSource = typeof UsageSource.Type

const amounts = <S extends Schema.Top>(amount: S) =>
  Schema.Struct({ input: amount, output: amount, cacheRead: amount, cacheWrite: amount })

export const UsageTokens = amounts(Schema.Natural)

export type UsageTokens = typeof UsageTokens.Type

export const UsageCost = amounts(Schema.Finite)

export type UsageCost = typeof UsageCost.Type

const longestRange = 400 * 24 * 60 * 60_000

export const UsageRequest = Schema.Struct({
  starts: Schema.NonEmptyArray(Schema.Int).check(Schema.isMaxLength(400)),
  end: Schema.Int,
}).check(
  Schema.makeFilter(
    ({ starts, end }) =>
      end - starts[0] <= longestRange &&
      starts.every((start, slot) => start < (starts[slot + 1] ?? end)),
  ),
)

export type UsageRequest = typeof UsageRequest.Type

export const UsageEntry = Schema.Struct({
  slot: Schema.Natural,
  source: UsageSource,
  provider: ProviderName,
  model: Schema.NonEmptyString,
  project: Schema.String,
  observer: Schema.optionalKey(Schema.Literal(true)),
  responses: Schema.Natural,
  tokens: UsageTokens,
  cost: Schema.optionalKey(UsageCost),
  partialCost: Schema.optionalKey(Schema.Literal(true)),
})

export type UsageEntry = typeof UsageEntry.Type

const UsageSessions = Schema.Struct({
  source: UsageSource,
  providers: Schema.Array(ProviderName),
  count: Schema.Natural,
})

export const UsageReport = Schema.Struct({
  entries: Schema.Array(UsageEntry),
  sessions: Schema.Array(UsageSessions),
  pricedAt: Schema.NullOr(Schema.Natural),
  indexing: Schema.optionalKey(Schema.Struct({ done: Schema.Natural, total: Schema.Natural })),
})

export type UsageReport = typeof UsageReport.Type
