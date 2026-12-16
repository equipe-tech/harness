import type { AccountUsage, ProviderUsage } from '@harness/contracts/provider-account'
import { Duration } from 'effect'

import { quotaClock, quotaTimestamp } from './quota-window.ts'
import type { resetFormat } from './quota-window.ts'

type Health = NonNullable<AccountUsage['health']>

type Issue = NonNullable<ProviderUsage['issues']>[number]

const checks: Record<Health['status'], string> = {
  Ready: 'Signed in',
  SignedOut: 'Signed out',
  Unavailable: 'Usage check failed',
  Unsupported: 'Usage checks not supported',
  RateLimited: 'Rate limited',
  Incompatible: 'Incompatible CLI',
}

const versionLabel = (version?: string) => version && `Version ${version}`

const distant = Duration.toMillis(Duration.days(6))

const originTime = (at: number, now: number | null, format?: ReturnType<typeof resetFormat>) =>
  (now !== null && Math.abs(at - now) >= distant && quotaTimestamp(at, format?.full)) ||
  quotaClock(at, now, format)

const clients: Record<AccountUsage['provider'], string> = {
  Claude: 'Claude Code',
  Codex: 'Codex CLI',
}

export const clientName = (provider: AccountUsage['provider'], version?: string) =>
  [clients[provider], version].filter(Boolean).join(' ')

export const providerIssue = ({ status, version }: Issue) =>
  [status === 'Unavailable' ? 'Provider unavailable' : checks[status], versionLabel(version)]
    .filter(Boolean)
    .join(' · ')

const lastReading = ({ health, windows }: AccountUsage) => {
  const success =
    health?.lastSuccessAt ?? (health?.status === 'Ready' ? health.checkedAt : undefined)

  if (success !== undefined) {
    return { verb: 'checked', at: success }
  }

  if (windows && windows.length > 0) {
    return { verb: 'observed', at: Math.max(...windows.map(({ observedAt }) => observedAt)) }
  }

  return { verb: 'checked', at: health?.checkedAt }
}

export const accountOrigin = (
  account: AccountUsage,
  now: number | null,
  format?: ReturnType<typeof resetFormat>,
) => {
  const { health } = account
  const { verb, at } = lastReading(account)
  const status = health && health.status !== 'Ready' ? checks[health.status] : undefined

  return [
    clientName(account.provider, health?.version),
    status,
    at !== undefined && `${verb} ${originTime(at, now, format)}`,
    health?.retryAt !== undefined && `retry ${originTime(health.retryAt, now, format)}`,
  ]
    .filter(Boolean)
    .join(' · ')
}
