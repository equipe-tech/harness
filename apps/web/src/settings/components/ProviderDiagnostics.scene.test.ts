import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { defaultUsage } from '../usage-preferences.ts'
import { ProvidersPageNoDeps } from './ProvidersPage.ts'
import { UsagePage } from './UsagePage.ts'

const usage = {
  accounts: [
    {
      provider: 'Codex',
      id: 'work',
      label: 'Work',
      windows: [{ window: 300, observedAt: 100, resetsAt: 900_000, usedPercent: 43 }],
      health: { status: 'Ready', checkedAt: 100, plan: 'Team' },
    },
  ],
  issues: [{ provider: 'Claude', status: 'Incompatible', version: '1.2.3' }],
} as const

test('Providers explains a missing account separately from the connected provider', () => {
  const claude = HtmlLocator.role('region', { name: 'Claude' })
  const codex = HtmlLocator.role('region', { name: 'Codex' })

  HtmlScene.start(ProvidersPageNoDeps, { live: true, now: 200 })
    .loaded('usage', usage)
    .expect(Locator.inside(claude, Locator.text('Incompatible CLI · Version 1.2.3')))
    .toExist()
    .expect(Locator.inside(codex, Locator.text('Signed in · Plan: Team')))
    .toExist()
})

test('Usage keeps provider issues visible with no accounts and details out of the sidebar', () => {
  const props = {
    footer: false,
    sidebarVisible: true,
    preferences: defaultUsage,
    saved: true,
    now: 200,
  }

  HtmlScene.start(UsagePage, props)
    .loaded('usage', { ...usage, accounts: [] })
    .expect(Locator.text('Claude · Incompatible CLI · Version 1.2.3'))
    .toExist()
    .loaded('usage', usage)
    .expect(Locator.text('Signed in · Plan: Team'))
    .toExist()
    .props({ ...props, footer: true })
    .expect(HtmlLocator.role('button', { name: 'Usage: Codex · 5-hour window · 43% used' }))
    .toExist()
    .expect(Locator.text('Team'))
    .toBeAbsent()
    .expect(Locator.text('1.2.3'))
    .toBeAbsent()
})
