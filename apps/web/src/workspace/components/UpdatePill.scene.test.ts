import { expect, test } from 'bun:test'

import type { DesktopUpdateState } from '@harness/contracts/desktop-update'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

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

test('requests the shown install once and stays busy until the state changes', () => {
  const restart = HtmlLocator.role('button', { name: 'Harness 1.4.0 is ready. Restart to update' })

  const confirming = HtmlLocator.role('button', {
    name: 'Confirm the restart to install Harness 1.4.0',
  })

  HtmlScene.start(UpdatePill, { update: { state: ready, pending: null, announced: [] } })
    .expect(HtmlLocator.role('button', { name: "What's new in Harness 1.4.0" }))
    .toExist()
    .click(restart)
    .emitted({ _tag: 'Requested', action: { _tag: 'Install', version: '1.4.0' } })
    .props({ update: { state: ready, pending: 'Install', announced: [] } })
    .click(confirming)
    .check(({ emitted }) => expect(emitted).toEqual([]))
})
