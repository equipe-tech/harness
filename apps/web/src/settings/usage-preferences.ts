import type { AccountUsage } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'
import { Effect, Schema } from 'effect'

import { accountWide, currentWindows, quotaPace, quotaWindowName } from './quota-window.ts'

export const Percentages = Schema.Literals(['Used', 'Remaining'])

export const UsagePreferences = Schema.Struct({
  sidebar: Schema.Boolean,
  sidebarPercentages: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  percentages: Percentages,
  pins: Schema.NullOr(Schema.Array(Schema.NonEmptyString)),
  order: Schema.Array(Schema.NonEmptyString),
})

export type UsagePreferences = typeof UsagePreferences.Type

export const defaultUsage: UsagePreferences = {
  sidebar: true,
  sidebarPercentages: false,
  percentages: 'Used',
  pins: null,
  order: [],
}

export const accountKey = ({ provider, id }: Pick<AccountUsage, 'provider' | 'id'>) =>
  `${provider}:${id}`

const displayPercent = (used: number, mode: typeof Percentages.Type) =>
  mode === 'Used' ? used : 100 - used

const usageWindow = (
  account: AccountUsage,
  quota: Quota,
  percentages: typeof Percentages.Type,
  now: number | null,
) => {
  const pace = quotaPace(quota, now)
  const percent = displayPercent(quota.usedPercent, percentages)
  const value = `${percent}% ${percentages.toLowerCase()}`

  return {
    id: JSON.stringify([account.provider, account.id, quota.window]),
    name: quotaWindowName(quota.window),
    percent,
    pace: pace && {
      status: pace.status,
      target: displayPercent(pace.expectedUsed, percentages),
      limitAt: pace.limitAt,
    },
    value,
    quota,
  }
}

const accountNumbers = (accounts: ReadonlyArray<AccountUsage>) => {
  const numbers = new Map<string, string>()

  for (const group of Map.groupBy(accounts, ({ provider }) => provider).values()) {
    if (group.length > 1) {
      group
        .map(accountKey)
        .sort()
        .forEach((key, index) => numbers.set(key, `#${index + 1}`))
    }
  }

  return numbers
}

type UsageWindow = ReturnType<typeof usageWindow>

const defaultPins = (windows: ReadonlyArray<UsageWindow>) => {
  const shared = windows.filter(({ quota }) => accountWide(quota.window))

  return (shared.length > 0 ? shared : windows.slice(0, 1)).map(({ id }) => id)
}

export const usageCards = (
  accounts: ReadonlyArray<AccountUsage>,
  { order, pins, percentages }: UsagePreferences,
  now: number | null,
) => {
  const numbers = accountNumbers(accounts)
  const rank = new Map(order.map((id, index) => [id, index]))

  const cards = accounts
    .map((account) => {
      const id = accountKey(account)
      const number = numbers.get(id)
      const label = account.id === '' ? 'Unlisted account' : account.label

      return {
        id,
        account,
        provider: account.provider,
        number,
        heading: number ? `${account.provider} ${number}` : account.provider,
        name: `${account.provider} · ${label}`,
        label,
        unavailable: account.windows === null,
        windows: currentWindows(account.windows, now).map((quota) =>
          usageWindow(account, quota, percentages, now),
        ),
      }
    })
    .sort((a, b) => (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length))

  const selected = pins ?? cards.flatMap(({ windows }) => defaultPins(windows))

  return { cards, selected }
}

export type UsageCards = ReturnType<typeof usageCards>

export const pinnedAccounts = ({ cards, selected }: UsageCards) =>
  cards.flatMap((card) => {
    const pins = card.windows.filter(({ id }) => selected.includes(id))
    const [first, ...others] = pins

    if (first === undefined) {
      return []
    }

    const tightest = others.reduce(
      (current, pin) => (pin.quota.usedPercent > current.quota.usedPercent ? pin : current),
      first,
    )

    return [{ card, pins, tightest }]
  })

export type PinnedAccount = ReturnType<typeof pinnedAccounts>[number]
