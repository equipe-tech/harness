import { expect, test } from 'bun:test'

import type { AccountUsage } from '@harness/contracts/provider-account'

import { accountOrigin } from './provider-diagnostics.ts'
import { resetFormat } from './quota-window.ts'

const format = resetFormat('en-GB', 'UTC')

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

  expect(accountOrigin({ ...account, health }, 0, format)).toBe(
    'Claude Code · Rate limited · checked 00:02 · retry 00:10',
  )

  const later = { ...health, retryAt: 8 * 86_400_000 }

  expect(accountOrigin({ ...account, health: later }, 0, format)).toBe(
    'Claude Code · Rate limited · checked 00:02 · retry 9 Jan 1970 at 00:00',
  )
})

test('without a successful check the latest observation is not evidence of sign-in', () => {
  const health = { status: 'SignedOut', checkedAt: 300_000 } as const

  expect(accountOrigin({ ...account, health }, 0, format)).toBe(
    'Claude Code · Signed out · observed 00:03',
  )

  expect(accountOrigin(account, 0, format)).toBe('Claude Code · observed 00:03')
})
