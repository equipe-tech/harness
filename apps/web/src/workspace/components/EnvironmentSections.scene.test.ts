import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator, Scene } from 'effect/ui/testing'

import { AppMessage } from '../../app-state.ts'
import { EnvironmentDirectory } from '../environment-directory.ts'
import { CopyButton } from './CopyButton.ts'
import { environmentStatus } from './EnvironmentNotice.ts'
import { environmentSidebar } from './EnvironmentSections.ts'

type Entry = EnvironmentDirectory['entries'][number]

const Sections = Html.component({
  name: 'EnvironmentSectionsScene',
  props: Schema.Struct({ environments: EnvironmentDirectory }),
  model: Schema.Struct({}),
  message: AppMessage,
  events: AppMessage,
}).make({
  init: () => ({}),
  update: ($, message) => $.emit(message),
  view: (h) => {
    const { environments } = h.props

    return h.div.children(
      environmentSidebar(h, { environments, sidebarNow: null, panelOpen: false }),
      h.main.children(environmentStatus(h, { environments })),
    )
  },
})

const id = ThreadId.make('same')

const thread: ThreadSummary = {
  id,
  project: '/work/atlas',
  projectName: 'atlas',
  title: 'Review',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
}

const entry = (name: string, changes: Partial<Entry> = {}): Entry => ({
  id: name,
  name,
  state: 'Online',
  threads: [thread],
  projects: [{ name: 'atlas', path: '/work/atlas' }],
  stale: false,
  ...changes,
})

const scene = (active: string, ...entries: ReadonlyArray<Entry>) =>
  HtmlScene.start(Sections, { environments: { active, entries, preparing: null } })

test('opens a thread and a project on their own node when two nodes share the ID and the path', () => {
  const one = HtmlLocator.role('region', { name: 'one' })
  const two = HtmlLocator.role('region', { name: 'two' })
  const review = HtmlLocator.role('button', { name: /Review/ })

  scene('local', entry('local', { threads: [] }), entry('one'), entry('two'))
    .click(Locator.inside(two, review))
    .emitted(AppMessage.ChoseEnvironment({ id: 'two', thread: id }))
    .click(Locator.inside(one, review))
    .emitted(AppMessage.ChoseEnvironment({ id: 'one', thread: id }))
    .click(Locator.inside(two, HtmlLocator.role('button', { name: 'New chat in atlas on two' })))
    .emitted(AppMessage.ChoseEnvironment({ id: 'two', project: '/work/atlas', newChat: true }))
})

const renew = Locator.text('bun apps/desktop/scripts/manage-nodes.ts renew node')

const revalidate = (reason: string) =>
  scene('local', entry('local'), entry('node', { state: 'Revalidate', reason }))

test('suggests a renewal only for a session that ended, never for a host that failed a check', () => {
  for (const reason of ['Pairing', 'Unauthorized']) {
    revalidate(reason).expect(renew).toExist()
  }

  for (const reason of [
    'EnvironmentMismatch',
    'HostKey',
    'Authentication',
    'Untrusted',
    'Unsafe',
    'Corrupt',
    'Unknown',
  ]) {
    revalidate(reason).expect(renew).toBeAbsent()
  }
})

const refused = (name: string) =>
  entry(name, { state: 'Revalidate', reason: 'Pairing', threads: [], projects: [] })

const renewalOf = (name: string) =>
  Locator.inside(
    HtmlLocator.role('region', { name }),
    Locator.text(`bun apps/desktop/scripts/manage-nodes.ts renew ${name}`),
  )

test.each([
  ['Local is open', 'local'],
  ['one of them is open', 'one'],
])('two nodes whose sessions ended each offer their own renewal while %s', (_, active) => {
  const shown = scene(active, entry('local'), refused('one'), refused('two'))
    .expect(renewalOf('one'))
    .toExist()
    .expect(renewalOf('two'))
    .toExist()

  const copies = Scene.children(shown.view, CopyButton).map(({ props }) => props)
  const label = 'Copy renew command'

  expect(copies).toHaveLength(2)

  expect(copies).toContainEqual({
    text: 'bun apps/desktop/scripts/manage-nodes.ts renew one',
    label,
  })

  expect(copies).toContainEqual({
    text: 'bun apps/desktop/scripts/manage-nodes.ts renew two',
    label,
  })
})

test('leads back to Local from a node that has never loaded', () => {
  const main = HtmlLocator.role('main')
  const node = entry('node', { state: 'Connecting', threads: [], projects: [] })

  scene('node', entry('local', { name: 'Local' }), node)
    .expect(Locator.inside(main, HtmlLocator.role('status')))
    .toHaveText('Connecting…')
    .click(Locator.inside(main, HtmlLocator.role('button', { name: 'Go to Local' })))
    .emitted(AppMessage.ChoseEnvironment({ id: 'local' }))
})

test('an unconfirmed reply reopens its draft on the node that holds it', () => {
  const unconfirmed = {
    key: 'send:same:original',
    state: 'Unconfirmed',
    title: 'Review',
    target: { thread: id },
  } as const

  const two = HtmlLocator.role('region', { name: 'two' })

  scene('local', entry('local'), entry('one'), entry('two', { sends: [unconfirmed] }))
    .expect(Locator.inside(two, Locator.text('Message not confirmed: Review')))
    .toExist()
    .click(HtmlLocator.role('button', { name: 'Open draft' }))
    .emitted(AppMessage.OpenedAlert({ key: 'environment:["two","send:same:original"]' }))
})
