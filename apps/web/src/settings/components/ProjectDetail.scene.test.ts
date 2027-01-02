import { test } from 'bun:test'

import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { issued } from '../../app-scene.test-utils.ts'
import { RemoveProject } from '../../projects/project-commands.ts'
import { ProjectDetailEvents, ProjectDetailNoDeps } from './ProjectDetail.ts'

const project = { name: 'harness', path: '/work/harness', shown: '~/work/harness' }
const dialog = HtmlLocator.role('alertdialog', { name: 'Remove harness?' })
const confirm = Locator.inside(dialog, HtmlLocator.role('button', { name: 'Remove project' }))

test('removes the project only after confirmation and keeps the dialog open after a refusal', () => {
  HtmlScene.start(ProjectDetailNoDeps, { live: true, project, captain: null, refreshing: false })
    .click(HtmlLocator.role('button', { name: 'Remove' }))
    .expect(dialog)
    .toExist()
    .props({ live: true, project, captain: null, refreshing: true })
    .expect(confirm)
    .toBeDisabled()
    .props({ live: true, project, captain: null, refreshing: false })
    .click(confirm)
    .expectExact(issued(RemoveProject.make({ path: project.path })))
    .fail(RemoveProject, new WorkspaceError({ reason: 'OpenRun' }))
    .expect(Locator.inside(dialog, HtmlLocator.role('alert')))
    .toHaveText('A thread in this project is still running. Stop it first.')
    .click(confirm)
    .expectExact(issued(RemoveProject.make({ path: project.path })))
    .resolve(RemoveProject, Component.noop)
    .emitted(ProjectDetailEvents.RemovedProject())
    .expect(dialog)
    .toBeAbsent()
})
