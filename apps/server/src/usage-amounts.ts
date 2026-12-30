import type { UsageCost, UsageEntry } from '@harness/contracts/usage-report'

export const addedAmounts = (left: UsageCost | undefined, right: UsageCost): UsageCost => ({
  input: (left?.input ?? 0) + right.input,
  output: (left?.output ?? 0) + right.output,
  cacheRead: (left?.cacheRead ?? 0) + right.cacheRead,
  cacheWrite: (left?.cacheWrite ?? 0) + right.cacheWrite,
})

type Priced = Pick<UsageEntry, 'cost' | 'partialCost'>

export const mergedCost = (previous: Priced | undefined, price: UsageCost | undefined): Priced => {
  const cost = price === undefined ? previous?.cost : addedAmounts(previous?.cost, price)

  if (cost === undefined) {
    return {}
  }

  const partial =
    price === undefined ||
    previous?.partialCost === true ||
    (previous !== undefined && previous.cost === undefined)

  return { cost, ...(partial && { partialCost: true }) }
}
