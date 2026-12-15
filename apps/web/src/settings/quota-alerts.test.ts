import { expect, test } from 'bun:test'

import type { AccountUsage } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'

import { quotaAlerts } from './quota-alerts.ts'

const reading = (usedPercent: number, observedAt: number, resetsAt = 500): Quota => ({
  window: 300,
  usedPercent,
  observedAt,
  resetsAt,
})

const work = (windows: AccountUsage['windows']): AccountUsage => ({
  provider: 'Codex',
  id: 'private-id',
  label: 'private@example.org',
  windows,
})

const report = (...windows: ReadonlyArray<Quota>) => ({ accounts: [work(windows)] })

test('warns at 90% once per reset, without putting account details in the notification', () => {
  const [initial, first] = quotaAlerts(null, report(reading(89, 100)), 100)
  const [warned, warning] = quotaAlerts(initial, report(reading(90, 200)), 200)
  const [repeated, duplicate] = quotaAlerts(warned, report(reading(100, 300)), 300)

  expect(first).toEqual([])

  expect(warning).toEqual([
    { body: 'Codex · 5-hour window · 90% used', tag: 'quota:Codex:5-hour window' },
  ])

  expect(duplicate).toEqual([])
  expect(quotaAlerts(repeated, report(reading(90, 550, 900)), 550)[1]).toEqual(warning)
})

test('neither the account nor an unknown provider window key escapes to the system', () => {
  const [initial] = quotaAlerts(null, report(), 100)
  const quota = { ...reading(98, 200), window: 'private@example.org' }

  expect(quotaAlerts(initial, report(quota), 200)[1]).toEqual([
    { body: 'Codex · Window #1 · 98% used', tag: 'quota:Codex:Window #1' },
  ])
})

test('a silent initial limit needs a newer low observation after reset to confirm restoration', () => {
  const [initial, first] = quotaAlerts(null, report(reading(100, 100)), 100)
  const [missing, unavailable] = quotaAlerts(initial, { accounts: [work(null)] }, 500)
  const [expired, removed] = quotaAlerts(missing, report(reading(100, 100)), 501)
  const [stale, early] = quotaAlerts(expired, report(reading(2, 499, 900)), 510)
  const [pending, future] = quotaAlerts(stale, report(reading(2, 600, 900)), 520)
  const [restored, notice] = quotaAlerts(pending, report(reading(2, 550, 900)), 560)

  expect([...first, ...unavailable, ...removed, ...early, ...future]).toEqual([])

  expect(notice).toEqual([
    { body: 'Codex · 5-hour window · Quota restored', tag: 'quota:Codex:5-hour window' },
  ])

  expect(quotaAlerts(restored, report(reading(99, 540, 900)), 570)[1]).toEqual([])
  expect(quotaAlerts(restored, report(reading(3, 600, 900)), 610)[1]).toEqual([])
})

test('a warning belongs to one provider, account and window even across account reordering', () => {
  const high = reading(93, 100)
  const other = { ...work([high]), id: 'another' }
  const claude = { ...work([high]), provider: 'Claude' } as const
  const [initial] = quotaAlerts(null, { accounts: [work([high]), claude, other] }, 100)
  const low = reading(1, 600, 900)

  const accounts = [
    { ...other, windows: [low] },
    { ...claude, windows: [low] },
    work([{ ...low, window: 10_080 }]),
  ]

  const [remaining, alerts] = quotaAlerts(initial, { accounts }, 600)

  expect(alerts.map(({ tag }) => tag)).toEqual([
    'quota:Codex #1:5-hour window',
    'quota:Claude:5-hour window',
  ])

  expect(quotaAlerts(remaining, { accounts: [work([low]), other] }, 600)[1]).toEqual([
    { body: 'Codex #2 · 5-hour window · Quota restored', tag: 'quota:Codex #2:5-hour window' },
  ])
})
