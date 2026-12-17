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

test('Providers raises an incompatible CLI above the cards and keeps the connected plan in its row', () => {
  const claude = HtmlLocator.role('region', { name: 'Claude' })
  const codex = HtmlLocator.role('region', { name: 'Codex' })

  const notice =
    'Claude Code 1.2.3 is incompatible with Harness. Update it so Claude threads can run.'

  HtmlScene.start(ProvidersPageNoDeps, { live: true, now: 200 })
    .loaded('usage', usage)
    .expect(Locator.text(notice))
    .toExist()
    .expect(Locator.inside(claude, Locator.text(notice)))
    .toBeAbsent()
    .expect(
      Locator.inside(
        claude,
        Locator.text('No Claude accounts on this host. Add one and usage appears here.'),
      ),
    )
    .toExist()
    .expect(Locator.inside(codex, Locator.text('Team')))
    .toExist()
    .expect(Locator.inside(codex, Locator.text('43%')))
    .toExist()
})

test('Usage keeps provider issues visible with no accounts and details out of the sidebar', () => {
  const props = {
    surface: 'Settings',
    sidebarVisible: true,
    preferences: defaultUsage,
    saved: true,
    now: 200,
  } as const

  HtmlScene.start(UsagePage, props)
    .loaded('usage', { ...usage, accounts: [] })
    .expect(Locator.text('Claude · Incompatible CLI · Version 1.2.3'))
    .toExist()
    .loaded('usage', usage)
    .expect(Locator.text('Codex CLI · checked'))
    .toExist()
    .expect(Locator.text('Team'))
    .toBeAbsent()
    .expect(Locator.text('Work · Codex CLI'))
    .toBeAbsent()
    .props({ ...props, surface: 'Summary' })
    .expect(HtmlLocator.role('button', { name: 'Usage: Codex · 5-hour window · 43% used' }))
    .toExist()
    .expect(Locator.text('Team'))
    .toBeAbsent()
    .expect(Locator.text('1.2.3'))
    .toBeAbsent()
})

test('Usage names each account when one provider has numbered cards', () => {
  const accounts = [...usage.accounts, { ...usage.accounts[0], id: 'home', label: 'Home' }]

  HtmlScene.start(UsagePage, {
    surface: 'Settings',
    sidebarVisible: true,
    preferences: defaultUsage,
    saved: true,
    now: 200,
  })
    .loaded('usage', { ...usage, accounts })
    .expect(Locator.text('Work · Codex CLI · checked'))
    .toExist()
    .expect(Locator.text('Home · Codex CLI · checked'))
    .toExist()
})
