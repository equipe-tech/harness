import { expect, test } from 'bun:test'

import type { AccountUsage } from '@harness/contracts/provider-account'
import type { Quota } from '@harness/contracts/provider-quota'
import { Effect } from 'effect'
import { Digest } from 'effect/crypto'

import { quotaAlerts } from './quota-alerts.ts'

const observe = (...args: Parameters<typeof quotaAlerts>) =>
  quotaAlerts(...args).pipe(Effect.provide(Digest.layerWebCrypto), Effect.runPromise)

const workTag = 'quota:70538e72ab1c0113301b44de3a470b0ece75407995b56d047596c509fe2e2ee2'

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

test('warns at 90% once per reset, without putting account details in the notification', async () => {
  const [initial, first] = await observe(null, report(reading(89, 100)), 100)

  const [warned, warning] = await observe(initial, report(reading(90, 200)), 200)

  const [repeated, duplicate] = await observe(warned, report(reading(100, 300)), 300)

  expect(first).toEqual([])

  expect(warning).toEqual([{ body: 'Codex · 5-hour window · 90% used', tag: workTag }])

  expect(duplicate).toEqual([])

  expect((await observe(repeated, report(reading(90, 550, 900)), 550))[1]).toEqual(warning)
})

test('keeps the exhausted account window internal to the observation', async () => {
  const [initial] = await observe(null, report(), 0)

  const [, alerts] = await observe(initial, report(reading(100, 200)), 200)

  expect(alerts).toEqual([
    {
      tag: workTag,
      body: 'Codex · 5-hour window · 100% used',
      exhausted: { provider: 'Codex', account: 'private-id', window: 300, resetsAt: 500 },
    },
  ])
})

test('neither the account nor an unknown provider window key escapes to the system', async () => {
  const [initial] = await observe(null, report(), 100)

  const quota = { ...reading(98, 200), window: 'private@example.org' }

  expect((await observe(initial, report(quota), 200))[1]).toEqual([
    {
      body: 'Codex · Window #1 · 98% used',
      tag: 'quota:2e90154a743c3e53045425c91c95c54357bec7203fcc5a65ad2518fd3cb86ef1',
    },
  ])
})

test('a silent initial limit needs a newer low observation after reset to confirm restoration', async () => {
  const [initial, first] = await observe(null, report(reading(100, 100)), 100)

  const [missing, unavailable] = await observe(initial, { accounts: [work(null)] }, 500)

  const [expired, removed] = await observe(missing, report(reading(100, 100)), 501)

  const [stale, early] = await observe(expired, report(reading(2, 499, 900)), 510)

  const [pending, future] = await observe(stale, report(reading(2, 600, 900)), 520)

  const [restored, notice] = await observe(pending, report(reading(2, 550, 900)), 560)

  expect([...first, ...unavailable, ...removed, ...early, ...future]).toEqual([])

  expect(notice).toEqual([{ body: 'Codex · 5-hour window · Quota restored', tag: workTag }])

  expect((await observe(restored, report(reading(99, 540, 900)), 570))[1]).toEqual([])

  expect((await observe(restored, report(reading(3, 600, 900)), 610))[1]).toEqual([])
})

test('a warning belongs to one provider, account and window even across account reordering', async () => {
  const high = reading(93, 100)
  const other = { ...work([high]), id: 'another' }
  const claude = { ...work([high]), provider: 'Claude' } as const

  const [empty] = await observe(null, report(), 0)

  const [initial, warnings] = await observe(empty, { accounts: [work([high]), claude, other] }, 100)

  const low = reading(1, 600, 900)

  const accounts = [
    { ...other, windows: [low] },
    { ...claude, windows: [low] },
    work([{ ...low, window: 10_080 }]),
  ]

  const [remaining, alerts] = await observe(initial, { accounts }, 600)

  expect(new Set(warnings.map(({ tag }) => tag)).size).toBe(3)
  expect(alerts).toHaveLength(2)
  expect(alerts[0]?.tag).toBe(warnings[2]?.tag)
  expect(alerts[1]?.tag).toBe(warnings[1]?.tag)

  const replacement = { ...work([reading(99, 600, 900)]), id: 'replacement' }

  const [, notices] = await observe(remaining, { accounts: [work([low]), replacement] }, 600)

  expect(warnings[0]).toEqual({ body: 'Codex #2 · 5-hour window · 93% used', tag: workTag })
  expect(notices[0]).toEqual({ body: 'Codex #1 · 5-hour window · Quota restored', tag: workTag })
  expect(notices[1]?.body).toContain('Codex #2')
  expect(notices[1]?.tag).not.toBe(workTag)
})
