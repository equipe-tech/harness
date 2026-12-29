import { test } from 'bun:test'

import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { HtmlLocator, HtmlPlay, HtmlScene } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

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

test('omits a step that a recovered setup skipped', () => {
  const recovered = [
    { step: 'Project', startedAt: 1000 },
    { step: 'Checkout', startedAt: 1200 },
  ] as const

  HtmlScene.start(StartupSteps, { checkout, progress: { steps: recovered }, failed: false })
    .expect(setup)
    .toHaveText('Check project200msCheck out filesmainStart agent')
})

test('keeps timing the current step while no new progress arrives', () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(6200)

    const play = yield* HtmlPlay.make(StartupSteps, {
      checkout,
      progress: { steps },
      failed: false,
    })

    const elapsed = Locator.inside(running, Locator.className('startup-elapsed'))

    yield* play.expect(elapsed).toHaveText('5s')

    yield* TestClock.adjust('2 seconds')

    yield* play.expect(elapsed).toHaveText('7s')
  }).pipe(
    Effect.scoped,
    Effect.provide(TestHost.layer().pipe(Layer.provideMerge(TestClock.layer()))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  ))

test('claims no step for a failure whose progress the server no longer has', () => {
  HtmlScene.start(StartupSteps, { checkout, progress: null, failed: true })
    .expect(setup)
    .toHaveText('Worktree setup failed')
})
