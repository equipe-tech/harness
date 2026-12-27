import { expect, test } from 'bun:test'

import type { DesktopUpdateState } from '@harness/contracts/desktop-update'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Popover, PopoverEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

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

const press = PopoverEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })

test('requests the shown install once and stays busy until the state changes', () => {
  HtmlScene.start(UpdatePill, { update: offered })
    .expect(HtmlLocator.role('button', { name: 'Harness 1.4.0 is ready. Restart to update' }))
    .toExist()
    .childEmit(Popover, press)
    .emitted(install)
    .props({ update: { ...offered, pending: 'Install' } })
    .childEmit(Popover, press)
    .check(({ emitted }) => expect(emitted).toEqual([]))
    .expect(HtmlLocator.role('button', { name: 'Confirm the restart to install Harness 1.4.0' }))
    .toHaveAttribute('aria-busy', 'true')
})

test('the hover card carries the release notes and the same install', () => {
  HtmlScene.start(UpdatePill, { update: offered })
    .childEmit(Popover, PopoverEvents.RequestedOpen({ reason: 'trigger-hover', triggerId: null }))
    .check(({ emitted }) => expect(emitted).toEqual([]))
    .expect(Locator.text('Faster startup'))
    .toExist()
    .click(HtmlLocator.role('button', { name: 'Restart to update' }))
    .emitted(install)
})
