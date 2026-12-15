import { expect, test } from 'bun:test'

import type { AccountUsage } from '@harness/contracts/provider-account'

import { accountDiagnostics } from './provider-diagnostics.ts'
import { resetFormat } from './quota-window.ts'

const format = resetFormat('en-GB', 'UTC').clock

const account: AccountUsage = {
  provider: 'Claude',
  id: 'work',
  label: 'Work',
  windows: [
    { window: 'five_hour', observedAt: 180_000, resetsAt: 900_000, usedPercent: 9 },
    { window: 'seven_day', observedAt: 60_000, resetsAt: 900_000, usedPercent: 5 },
  ],
}

test('a failed check shows the last success, not the failed attempt or a quota observation', () => {
  const health = {
    status: 'RateLimited',
    checkedAt: 300_000,
    lastSuccessAt: 120_000,
    retryAt: 600_000,
  } as const

  expect(accountDiagnostics({ ...account, health }, format)).toBe(
    'Rate limited · Last successful check: 00:02 · Retry at 00:10',
  )
})

test('without a successful check the latest observation is not evidence of sign-in', () => {
  const health = { status: 'SignedOut', checkedAt: 300_000 } as const

  expect(accountDiagnostics({ ...account, health }, format)).toBe(
    'Signed out · Last observed: 00:03',
  )

  expect(accountDiagnostics(account, format)).toBe('Last observed: 00:03')
})
