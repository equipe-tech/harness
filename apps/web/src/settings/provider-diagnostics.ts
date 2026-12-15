import type { AccountUsage, ProviderUsage } from '@harness/contracts/provider-account'

import { quotaTimestamp } from './quota-window.ts'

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
