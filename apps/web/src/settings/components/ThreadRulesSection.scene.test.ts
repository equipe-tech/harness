import { test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { ThreadRulesSectionNoDeps, UpdateThreadRule } from './ThreadRulesSection.ts'

const inactive = HtmlLocator.role('combobox', { name: 'Complete inactive threads' })
const collaboration = HtmlLocator.role('switch', { name: 'Let agents work with other threads' })

test('keeps a saved period outside the choices and restores a rule after a failed save', () => {
  HtmlScene.start(ThreadRulesSectionNoDeps, { live: true })
    .loaded('rules', { inactivityDays: 14, merged: false, coordination: true })
    .expect(inactive)
    .toHaveText('After 14 days')
    .click(collaboration)
    .expectExact(issued(UpdateThreadRule.make({ change: { field: 'coordination', value: false } })))
    .expect(collaboration)
    .toBeDisabled()
    .expect(inactive)
    .toBeDisabled()
    .fail(UpdateThreadRule, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(collaboration)
    .toHaveAttribute('aria-checked', 'true')
    .expect(collaboration)
    .toBeDisabled(false)
})
