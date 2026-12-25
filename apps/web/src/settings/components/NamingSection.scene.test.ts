import { test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { NamingSectionNoDeps, UpdateNamingSetting } from './NamingSection.ts'

const titles = HtmlLocator.role('switch', { name: 'Automatic thread titles' })
const model = HtmlLocator.role('combobox', { name: 'Naming model' })

test('sends only the title toggle and restores the switch after a failed save', () => {
  HtmlScene.start(NamingSectionNoDeps, { live: true, picker: null })
    .keepPending('choices')
    .loaded('naming', { automaticTitles: true, namingModel: 'saved' })
    .expect(model)
    .toBeDisabled(false)
    .click(titles)
    .expectExact(
      issued(
        UpdateNamingSetting.make({
          change: { field: 'automaticTitles', value: false },
        }),
      ),
    )
    .expect(titles)
    .toBeDisabled()
    .expect(model)
    .toBeDisabled()
    .fail(UpdateNamingSetting, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(titles)
    .toHaveAttribute('aria-checked', 'true')
    .expect(titles)
    .toBeDisabled(false)
})
