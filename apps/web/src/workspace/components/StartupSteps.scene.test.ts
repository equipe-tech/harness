import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { StartupSteps } from './StartupSteps.ts'

const steps = [
  { step: 'Project', startedAt: 1000 },
  { step: 'Fetch', startedAt: 1200 },
] as const

const checkout = { _tag: 'NewWorktree', base: 'main', fromRemote: true } as const
const setup = HtmlLocator.role('list', { name: 'Chat setup' })
const running = Locator.attr('aria-current', 'step')

test('lists the steps ahead while the setup runs and marks the current one', () => {
  HtmlScene.start(StartupSteps, { checkout, progress: { steps }, failed: false })
    .expect(running)
    .toHaveText('Fetch base branchmain')
    .expect(setup)
    .toHaveText('Check project200msFetch base branchmainCheck out filesStart agent')
})

test('ends a failed setup at the step that broke', () => {
  HtmlScene.start(StartupSteps, { checkout, progress: { steps, endedAt: 1700 }, failed: true })
    .expect(running)
    .toBeAbsent()
    .expect(setup)
    .toHaveText('Check project200msFetch base branchmain500ms')
})

test('claims no step for a failure whose progress the server no longer has', () => {
  HtmlScene.start(StartupSteps, { checkout, progress: null, failed: true })
    .expect(setup)
    .toHaveText('Worktree setup failed')
})
