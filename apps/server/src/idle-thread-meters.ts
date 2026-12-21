import type { ProviderAccount } from '@harness/agent-loop/model-provider'
import { Array, Clock, Effect, Equal } from 'effect'

import type { MeterSources } from './workspace-meters.ts'

export type QuotaCheck = {
  readonly provider: ProviderAccount['provider']
  readonly accounts: ReadonlyArray<string>
  readonly readAt: number
  readonly expiresAt: number
}

export const quotaAccounts = (listed: ReadonlyArray<ProviderAccount>) => {
  const ids = (provider: ProviderAccount['provider']) =>
    Array.dedupe(
      listed
        .values()
        .filter((account) => account.provider === provider)
        .map(({ id }) => id),
    )

  return { Claude: ids('Claude'), Codex: ids('Codex') }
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
      !Equal.equals(accounts[check.provider], check.accounts)
  })
}
