import { expect, test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Popover, PopoverEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { defaultUsage } from '../usage-preferences.ts'
import { UsagePage } from './UsagePage.ts'

const usage = {
  accounts: [
    {
      provider: 'Codex',
      id: 'lab',
      label: 'lab@example.com',
      windows: [
        { window: 300, usedPercent: 32, observedAt: 0, resetsAt: 500_000 },
        { window: 10_080, usedPercent: 61, observedAt: 0, resetsAt: 900_000 },
      ],
    },
  ],
} as const

const account = 'sidebar-account-Codex:lab'

const hover = PopoverEvents.RequestedOpen({ reason: 'trigger-hover', triggerId: account })

const summary = (sidebarPercentages: boolean) =>
  HtmlScene.start(UsagePage, {
    surface: 'Summary',
    view: 'Limits',
    sidebarVisible: true,
    preferences: { ...defaultUsage, sidebarPercentages },
    saved: true,
    now: 200,
  }).loaded('usage', usage)

const label = Locator.text('lab@example.com')

const ring = HtmlLocator.role('button', {
  name: 'Usage: Codex · 5-hour window · 32% used, 7-day window · 61% used',
})

test('the ring keeps the number of the tightest window behind the preference', () => {
  summary(false).expect(ring).toHaveText('')

  summary(true).expect(ring).toHaveText('61%')
})

test('hover shows the account and a press opens Usage even after the card is open', () => {
  summary(false)
    .expect(label)
    .toBeAbsent()
    .childEmit(Popover, 'sidebar-usage', hover)
    .expect(label)
    .toExist()
    .check(({ emitted }) => expect(emitted).toEqual([]))
    .childEmit(Popover, 'sidebar-usage', PopoverEvents.RequestedClose({ reason: 'trigger-press' }))
    .emitted({ _tag: 'RequestedDialog', open: true })
    .expect(label)
    .toBeAbsent()
})

const codex = (id: string, usedPercent: number, resetsAt = 900_000) => ({
  provider: 'Codex' as const,
  id,
  label: `${id}@example.com`,
  windows: [{ window: 300, usedPercent, observedAt: 0, resetsAt }],
})

test('an open card stays on its account and does not come back after its ring is gone', () => {
  const lab = codex('lab', 20)
  const work = codex('work', 30)
  const expired = codex('first', 10, 100)

  summary(false)
    .loaded('usage', { accounts: [codex('first', 10), lab, work] })
    .childEmit(Popover, 'sidebar-usage', hover)
    .loaded('usage', { accounts: [expired, lab, work] })
    .expect(label)
    .toExist()
    .loaded('usage', { accounts: [expired, work] })
    .expect(Locator.text('work@example.com', { exact: false }))
    .toBeAbsent()
    .childEmit(Popover, 'sidebar-usage', PopoverEvents.Settled({ open: false }))
    .loaded('usage', { accounts: [lab, work] })
    .expect(label)
    .toBeAbsent()
})

test.each([
  [4, 'normal', '96%'],
  [90, 'high', '10%'],
  [100, 'limit', '0%'],
] as const)('%i percent used is a %s ring while showing what remains', (used, level, text) => {
  const button = HtmlLocator.role('button', { name: /^Usage: Codex/u })

  HtmlScene.start(UsagePage, {
    surface: 'Summary',
    view: 'Limits',
    sidebarVisible: true,
    preferences: { ...defaultUsage, sidebarPercentages: true, percentages: 'Remaining' },
    saved: true,
    now: 200,
  })
    .loaded('usage', { accounts: [codex('lab', used)] })
    .expect(button)
    .toHaveText(text)
    .expect(Locator.inside(button, Locator.className('usage-ring')))
    .toHaveAttribute('data-level', level)
})
