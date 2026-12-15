import type { AccountUsage, ProviderUsage } from '@harness/contracts/provider-account'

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
    return { label: 'Last successful check', at: success }
  }

  if (windows && windows.length > 0) {
    return { label: 'Last observed', at: Math.max(...windows.map(({ observedAt }) => observedAt)) }
  }

  return { label: 'Last check', at: health?.checkedAt }
}

export const accountOrigin = (
  account: AccountUsage,
  now: number | null,
  format?: ReturnType<typeof resetFormat>,
) => {
  const { health } = account
  const { label, at } = lastReading(account)
  const status = health && health.status !== 'Ready' ? checks[health.status] : undefined
  const verb = label === 'Last observed' ? 'observed' : 'checked'

  return [
    clientName(account.provider, health?.version),
    status,
    at !== undefined && `${verb} ${quotaClock(at, now, format)}`,
    health?.retryAt !== undefined && `retry ${quotaClock(health.retryAt, now, format)}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

export const accountDiagnostics = (account: AccountUsage, format?: Intl.DateTimeFormat) => {
  const { health } = account
  const { label, at } = lastReading(account)
  const timestamp = at === undefined ? undefined : quotaTimestamp(at, format)
  const retry = health?.retryAt === undefined ? undefined : quotaTimestamp(health.retryAt, format)

  return [
    health && checks[health.status],
    health?.plan && `Plan: ${health.plan}`,
    versionLabel(health?.version),
    timestamp && `${label}: ${timestamp}`,
    retry && `Retry at ${retry}`,
  ]
    .filter(Boolean)
    .join(' · ')
}
