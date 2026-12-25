import { test } from 'bun:test'

import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { ProjectDetail, ProjectDetailEvents } from './ProjectDetail.ts'
import { ProjectsPageNoDeps } from './ProjectsPage.ts'

const ledger = { name: 'Ledger', path: '/work/ledger', shown: '~/work/ledger' }
const atlas = { name: 'Atlas', path: '/work/atlas', shown: '~/work/atlas' }

test('a removed project stays absent during refresh and when reopening stale settings', () => {
  const settings = HtmlLocator.role('button', { name: 'Ledger settings' })

  HtmlScene.start(ProjectsPageNoDeps, { live: true, project: ledger.path })
    .keepPending('choices')
    .loaded('naming', { automaticTitles: true })
    .loaded('projects', [ledger, atlas])
    .loaded('projects', [ledger, atlas], { waiting: true })
    .childEmit(ProjectDetail, ledger.path, ProjectDetailEvents.RemovedProject())
    .emitted({ _tag: 'OpenedProject', project: null })
    .props({ live: true, project: null })
    .loaded('defaults', { folder: '/work', host: 'desktop' })
    .expect(settings)
    .toBeAbsent()
    .expect(HtmlLocator.role('button', { name: 'Atlas settings' }))
    .toExist()

  HtmlScene.start(ProjectsPageNoDeps, { live: true, project: null })
    .loaded('defaults', { folder: '/work', host: 'desktop' })
    .loaded('projects', [ledger, atlas], { waiting: true })
    .expect(settings)
    .toBeAbsent()
    .loaded('projects', [atlas])
    .expect(HtmlLocator.role('button', { name: 'Atlas settings' }))
    .toExist()
})

test('keeps a confirmed rename through refresh without renaming a different selection', () => {
  HtmlScene.start(ProjectsPageNoDeps, { live: true, project: ledger.path })
    .keepPending('choices')
    .loaded('naming', { automaticTitles: true })
    .loaded('projects', [ledger, atlas])
    .loaded('projects', [ledger, atlas], { waiting: true })
    .childEmit(
      ProjectDetail,
      ledger.path,
      ProjectDetailEvents.RenamedProject({ project: { path: ledger.path, name: 'Reports' } }),
    )
    .expect(HtmlLocator.role('heading', { name: 'Reports' }))
    .toExist()
    .props({ live: true, project: atlas.path })
    .loaded('naming', { automaticTitles: false })
    .expect(HtmlLocator.role('heading', { name: 'Atlas' }))
    .toExist()
    .props({ live: true, project: null })
    .loaded('defaults', { folder: '/work', host: 'desktop' })
    .expect(HtmlLocator.role('button', { name: 'Reports settings' }))
    .toExist()
    .loaded('projects', [{ ...ledger, name: 'Other tab' }, atlas])
    .expect(HtmlLocator.role('button', { name: 'Other tab settings' }))
    .toExist()
})

test.each([
  ['🚀 Launch', '🚀'],
  ['🇧🇷 Ledger', '🇧🇷'],
  ['atlas', 'A'],
])('shows the whole first character of %s in its avatar', (name, shown) => {
  const row = HtmlLocator.role('button', { name: `${name} settings` })

  HtmlScene.start(ProjectsPageNoDeps, { live: true, project: null })
    .loaded('defaults', { folder: '/work', host: 'desktop' })
    .loaded('projects', [{ ...ledger, name }])
    .expect(Locator.inside(row, Locator.className('avatar')))
    .toHaveText(shown)
})
