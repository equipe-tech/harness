import { test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { SetProjectNamingSettings } from '../../projects/project-commands.ts'
import { ProjectNamingSectionNoDeps } from './ProjectNamingSection.ts'

const project = '/work/ledger'
const titles = HtmlLocator.role('switch', { name: 'Automatic thread titles' })
const branch = HtmlLocator.role('combobox', { name: 'Branch naming' })
const model = HtmlLocator.role('combobox', { name: 'Naming model' })

test('preserves the branch mode when toggling titles and restores the switch after a failed save', () => {
  HtmlScene.start(ProjectNamingSectionNoDeps, { project, live: true })
    .keepPending('choices')
    .loaded('naming', { automaticTitles: true, branchNaming: 'semantic', namingModel: 'saved' })
    .click(titles)
    .expectExact(
      issued(
        SetProjectNamingSettings.make({
          project,
          automaticTitles: false,
          branchNaming: 'semantic',
          namingModel: 'saved',
        }),
      ),
    )
    .expect(titles)
    .toBeDisabled()
    .expect(branch)
    .toBeDisabled()
    .expect(model)
    .toBeDisabled()
    .fail(SetProjectNamingSettings, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(titles)
    .toHaveAttribute('aria-checked', 'true')
    .expect(titles)
    .toBeDisabled(false)
})

test('preview displays the server settings without allowing edits', () => {
  HtmlScene.start(ProjectNamingSectionNoDeps, { project, live: false })
    .expect(titles)
    .toBeAbsent()
    .loaded('naming', { automaticTitles: true, branchNaming: 'message', namingModel: 'saved' })
    .expect(titles)
    .toHaveAttribute('aria-checked', 'true')
    .expect(titles)
    .toBeDisabled()
    .expect(branch)
    .toBeDisabled()
    .expect(model)
    .toBeDisabled()
})
