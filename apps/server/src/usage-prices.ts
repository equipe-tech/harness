import type { UsageCost } from '@harness/contracts/usage-report'
import { Effect, Schema } from 'effect'
import { HttpClient, HttpClientResponse } from 'effect/http'

const source =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'

const Rates = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  cacheWriteHour: Schema.Finite,
})

type Rates = typeof Rates.Type

const PriceTier = Schema.Struct({
  above: Schema.Natural,
  standard: Rates,
  fast: Schema.optionalKey(Rates),
  ultrafast: Schema.optionalKey(Rates),
})

type PriceTier = typeof PriceTier.Type

export const PriceTable = Schema.Record(Schema.String, Schema.Array(PriceTier))

export type PriceTable = typeof PriceTable.Type

const Listing = Schema.Record(Schema.String, Schema.Unknown)

type Listing = typeof Listing.Type

const isListing = Schema.is(Listing)
const isPrice = Schema.is(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)))

const scaled = (rates: Rates, factor: number): Rates => ({
  input: rates.input * factor,
  output: rates.output * factor,
  cacheRead: rates.cacheRead * factor,
  cacheWrite: rates.cacheWrite * factor,
  cacheWriteHour: rates.cacheWriteHour * factor,
})

const listedRates = (listing: Listing, suffix: string): Rates | undefined => {
  const price = (name: string) => {
    const value = listing[`${name}${suffix}`]

    return isPrice(value) ? value : undefined
  }

  const input = price('input_cost_per_token')
  const output = price('output_cost_per_token')

  if (input === undefined || output === undefined) {
    return undefined
  }

  const cacheWrite = price('cache_creation_input_token_cost') ?? input

  return {
    input,
    output,
    cacheRead: price('cache_read_input_token_cost') ?? input,
    cacheWrite,
    cacheWriteHour: price('cache_creation_input_token_cost_above_1hr') ?? cacheWrite,
  }
}

const fastFactor = ({ provider_specific_entry: specific }: Listing) => {
  const factor = isListing(specific) ? specific['fast'] : undefined

  return isPrice(factor) ? factor : undefined
}

const listedTier = (listing: Listing, above: number, suffix: string): ReadonlyArray<PriceTier> => {
  const standard = listedRates(listing, suffix)

  if (standard === undefined) {
    return []
  }

  const factor = fastFactor(listing)

  const fast =
    factor === undefined ? listedRates(listing, `${suffix}_priority`) : scaled(standard, factor)

  const ultrafast = listedRates(listing, `${suffix}_ultrafast`)

  return [{ above, standard, ...(fast && { fast }), ...(ultrafast && { ultrafast }) }]
}

const tierName = /^input_cost_per_token(?<suffix>_above_(?<thousands>\d{1,6})k_tokens)$/u

const listedTiers = (listing: Listing) =>
  Object.keys(listing)
    .flatMap((name) => {
      const { suffix, thousands } = tierName.exec(name)?.groups ?? {}

      return suffix === undefined ? [] : listedTier(listing, Number(thousands) * 1000, suffix)
    })
    .concat(listedTier(listing, 0, ''))
    .sort((left, right) => right.above - left.above)

const providers = new Set<unknown>(['anthropic', 'openai'])

export const priceTable = (listings: Listing): PriceTable =>
  Object.fromEntries(
    Object.entries(listings).flatMap(([model, listing]) => {
      const tiers =
        isListing(listing) && providers.has(listing['litellm_provider']) ? listedTiers(listing) : []

      return tiers.length === 0 ? [] : [[model, tiers] as const]
    }),
  )

export const fetchPrices = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient

  const listings = yield* client
    .get(source)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Listing)),
    )

  return priceTable(listings)
}).pipe(Effect.scoped, Effect.timeout('30 seconds'))

export const promptThresholds = (prices: PriceTable) => [
  ...new Set(
    Object.values(prices)
      .flat()
      .map(({ above }) => above),
  ),
]

type PricedUsage = {
  readonly model: string
  readonly speed: string
  readonly above: number
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly cacheWriteHour: number
}

const speedRates = (tier: PriceTier, speed: string) => {
  switch (speed) {
    case 'fast':
      return tier.fast ?? tier.standard
    case 'ultrafast':
      return tier.ultrafast ?? tier.fast ?? tier.standard
    default:
      return tier.standard
  }
}

const listedPrices = (prices: PriceTable, model: string) =>
  Object.hasOwn(prices, model) ? prices[model] : undefined

export const usageCost = (prices: PriceTable, usage: PricedUsage): UsageCost | undefined => {
  const tiers =
    listedPrices(prices, usage.model) ?? listedPrices(prices, usage.model.replace(/\[1m\]$/u, ''))

  const tier = tiers?.find(({ above }) => above <= usage.above)

  if (tier === undefined) {
    return undefined
  }

  const rates = speedRates(tier, usage.speed)
  const hour = Math.min(usage.cacheWrite, usage.cacheWriteHour)

  return {
    input: usage.input * rates.input,
    output: usage.output * rates.output,
    cacheRead: usage.cacheRead * rates.cacheRead,
    cacheWrite: (usage.cacheWrite - hour) * rates.cacheWrite + hour * rates.cacheWriteHour,
  }
}
