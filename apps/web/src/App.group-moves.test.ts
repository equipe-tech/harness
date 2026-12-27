import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import { liveSidebar } from './app-queries.ts'
import { blankEditor, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChangeThreadGroup } from './workspace/change-thread-group.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'

const project = '/service'
const release = { id: 'release', name: 'Release', icon: 'package' } as const

const api: ThreadSummary = {
  id: ThreadId.make('api'),
  project,
  projectName: 'Service',
  provider: 'Codex',
  title: 'API',
  lastActivityAt: null,
  status: 'Idle',
  group: release,
}

const { group: _, ...loose } = api
const docs: ThreadSummary = { ...loose, id: ThreadId.make('docs'), title: 'Docs' }
const before = { preview: false, threads: [api, docs] }
const after = { preview: false, threads: [api, { ...docs, group: release }] }
const confirmed = { project, groups: [{ ...release, threads: [api.id, docs.id] }] }
const unavailable = new WorkspaceError({ reason: 'Unavailable' })

const intoRelease = {
  project,
  group: release.id,
  expectedMemberships: [{ thread: docs.id, group: null }],
}

const outOfRelease = {
  project,
  group: null,
  expectedMemberships: [{ thread: docs.id, group: release.id }],
}

const story = () =>
  Story.start(AppNoDeps, { selected: api.id })
    .loaded('workspace', before)
    .loaded('thread', threadDetail(api))

const docsGroup = ({ model, queries }: ReturnType<typeof story>) => {
  if (queries.workspace._tag !== 'Success') {
    throw new Error('Workspace is not loaded')
  }

  const shown = liveSidebar(queries.workspace.value, queries.thread, api.id, model.threadChanges)

  return shown.threads.find(({ id }) => id === docs.id)?.group ?? null
}

test('moves a dropped thread at once without a saving panel and holds further drags until the reply', () => {
  const drag = sidebarDrag(before.threads, null, AppMessage.DroppedThreads)
  const row = Locator.attr('data-drag-thread', docs.id)
  const panel = Locator.className('sidebar-groups')

  threadScene(before)(threadDetail(api))
    .expectMount(blankEditor)
    .expectMount(drag)
    .expect(row)
    .toExist()
    .mounted(drag, intoRelease)
    .expect(HtmlLocator.role('button', { name: /^Release.*2/u }))
    .toExist()
    .expect(panel)
    .toBeAbsent()
    .expect(row)
    .toBeAbsent()
    .loaded('workspace', after)
    .expect(panel)
    .toBeAbsent()
    .loaded('workspace', before)
    .fail(ChangeThreadGroup, unavailable)
    .expect(panel)
    .toExist()
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(row)
    .toExist()
})

test('keeps the move when the reply arrives before the list and retires it once the list agrees', () => {
  const view = story().send(AppMessage.DroppedThreads(intoRelease))

  expect(docsGroup(view)).toEqual(release)

  view.resolve(ChangeThreadGroup, confirmed)

  expect(view.model.groupPending).toBe(false)
  expect(docsGroup(view)).toEqual(release)

  view.loaded('workspace', after).send(AppMessage.ReflectedThreadChange({ sequence: 1 }))

  expect(docsGroup(view)).toEqual(release)

  view.loaded('workspace', before)

  expect(docsGroup(view)).toBeNull()
})

test('returns only a refused move to the group it came from', () => {
  const view = story()
    .send(AppMessage.DroppedThreads(intoRelease))
    .resolve(ChangeThreadGroup, confirmed)
    .send(AppMessage.DroppedThreads(outOfRelease))

  expect(docsGroup(view)).toBeNull()

  view.fail(ChangeThreadGroup, unavailable)

  expect(docsGroup(view)).toEqual(release)
  expect(view.model.groupError).toBe('Unavailable')
})

test('lets a newer membership from the list replace a move that is still saving', () => {
  const other = { id: 'other', name: 'Other' }

  const view = story()
    .send(AppMessage.DroppedThreads(intoRelease))
    .loaded('workspace', { ...before, threads: [api, { ...docs, group: other }] })

  expect(docsGroup(view)).toEqual(other)
})
