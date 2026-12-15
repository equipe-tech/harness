import { expect, test } from 'bun:test'

import type { AccountUsage } from '@harness/contracts/provider-account'

import { providerNotices } from './provider-notices.ts'
import { resetFormat } from './quota-window.ts'

const format = resetFormat('en-GB', 'UTC')

const hour = 3_600_000

const now = 10 * hour

const quota = (window: string, usedPercent: number, resetsAt: number) => ({
  window,
  usedPercent,
  resetsAt,
  observedAt: now,
})

const account = (id: string, windows: AccountUsage['windows']): AccountUsage => ({
  provider: 'Claude',
  id,
  label: `${id}@example.com`,
  windows,
})

const texts = (accounts: ReadonlyArray<AccountUsage>) =>
  providerNotices({ accounts }, now, format).map(({ text }) => text)

test('a full model-scoped window leaves the provider running without a notice', () => {
  expect(
    texts([
      account('work', [
        quota('five_hour', 35, now + hour),
        quota('seven_day_fable', 100, now + 9 * hour),
      ]),
      account('personal', [quota('seven_day_fable', 100, now + 9 * hour)]),
    ]),
  ).toEqual([])
})

test('every stopped account raises one notice with the earliest account return', () => {
  expect(
    texts([
      account('work', [
        quota('five_hour', 100, now + 5 * hour),
        quota('seven_day', 100, now + 7 * hour),
      ]),
      account('personal', [quota('five_hour', 100, now + 6 * hour)]),
    ]),
  ).toEqual(['Every Claude account reached its usage limit. The first one is back at 16:00.'])
})

test('one account with room left keeps the limit notice away', () => {
  expect(
    texts([
      account('work', [quota('five_hour', 100, now + 5 * hour)]),
      account('personal', [quota('five_hour', 42, now + 5 * hour)]),
    ]),
  ).toEqual([])
})

test('a signed-out account asks to sign in again', () => {
  const signedOut = {
    ...account('personal', null),
    health: { status: 'SignedOut', checkedAt: now },
  } as const

  expect(providerNotices({ accounts: [signedOut] }, now, format)).toEqual([
    {
      key: 'signed-out-Claude-personal',
      text: 'Your Claude sign-in for personal@example.com expired. Sign in so threads that use it can run again.',
      signIn: 'Claude',
    },
  ])
})
