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

const account = 'sidebar-account-0'

const hover = PopoverEvents.RequestedOpen({ reason: 'trigger-hover', triggerId: account })

const summary = (sidebarPercentages: boolean) =>
  HtmlScene.start(UsagePage, {
    surface: 'Summary',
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
