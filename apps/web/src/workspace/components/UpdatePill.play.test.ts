import { expect, test } from 'bun:test'

import type { DesktopUpdateState } from '@harness/contracts/desktop-update'
import { Effect } from 'effect'
import { HtmlLocator, HtmlPlay } from 'effect/ui/html/testing'
import { Locator, TestHost } from 'effect/ui/testing'

import { UpdatePill } from './UpdatePill.ts'

const ready: DesktopUpdateState = {
  currentVersion: '1.3.0',
  status: 'Ready',
  version: '1.4.0',
  percent: null,
  releaseNotes: '- Faster startup',
  releaseUrl: 'https://github.com/allt-tech/harness/releases/tag/v1.4.0',
  failure: null,
  notApplied: null,
}

const offered = { state: ready, pending: null, announced: [] } as const

const install = { _tag: 'Requested', action: { _tag: 'Install', version: '1.4.0' } } as const

const trigger = HtmlLocator.role('button', { name: 'Harness 1.4.0 is ready. Restart to update' })

const confirming = HtmlLocator.role('button', {
  name: 'Confirm the restart to install Harness 1.4.0',
})

test('a click requests the shown install once and stays busy until the state changes', async () => {
  await Effect.gen(function* () {
    const play = yield* HtmlPlay.make(UpdatePill, { update: offered })

    yield* play.click(trigger)

    expect(play.root.emitted).toEqual([install])

    play.root.setProps({ update: { ...offered, pending: 'Install' } })

    yield* play.expect(confirming).toHaveAttribute('aria-busy', 'true')

    yield* play.click(confirming)

    expect(play.root.emitted).toEqual([install])
  }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
})

test.each(['Enter', ' '])(
  'the key "%s" opens the release notes and leaves the install to the card',
  async (key) => {
    await Effect.gen(function* () {
      const play = yield* HtmlPlay.make(UpdatePill, { update: offered })

      yield* play.fire(trigger, 'keydown', { key })

      yield* play.expect(Locator.text('Faster startup')).toExist()

      expect(play.root.emitted).toEqual([])

      yield* play.click(HtmlLocator.role('button', { name: 'Restart to update' }))

      expect(play.root.emitted).toEqual([install])
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise)
  },
)
