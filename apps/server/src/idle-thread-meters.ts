import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import { Clock, Effect, Equal } from 'effect'

import type { MeterSources } from './workspace-meters.ts'

export type QuotaCheck = {
  readonly provider: ProviderAccount['provider']
  readonly accounts: ReadonlyArray<string>
  readonly readAt: number
  readonly expiresAt: number
}

const orderedAccounts = (ids: ReadonlySet<string>) => ({ ids, order: [...ids] })

export const quotaAccounts = (listed: ReadonlyArray<ProviderAccount>) => {
  const accounts = { Claude: new Set<string>(), Codex: new Set<string>() }

  for (const { provider, id } of listed) {
    accounts[provider].add(id)
  }

  return { Claude: orderedAccounts(accounts.Claude), Codex: orderedAccounts(accounts.Codex) }
}

export const watchMeters = (sources: MeterSources) => {
  let lastCheck = 0

  return Effect.gen(function* () {
    const accounts = quotaAccounts(yield* sources.accounts)
    const now = yield* Clock.currentTimeMillis
    const previous = lastCheck

    lastCheck = now

    return (check: QuotaCheck) =>
      now < previous ||
      now < check.readAt ||
      now >= check.expiresAt ||
      !Equal.equals(accounts[check.provider].order, check.accounts)
  })
}
