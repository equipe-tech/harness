import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { blankEditor, threadDetail, threadScene, issued } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { MarkThreadRead, MarkThreadUnread, PinThread } from './workspace/thread-organization.ts'
import { threadReadRequest, viewedThreadRead } from './workspace/thread-read.ts'

const current: ThreadSummary = {
  id: ThreadId.make('current'),
  project: '/one',
  projectName: 'One',
  title: 'Current',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const waiting: ThreadSummary = {
  ...current,
  project: '/two',
  projectName: 'Two',
  id: ThreadId.make('asking'),
  title: 'Pick a version',
  status: 'Waiting',
  lastActivityAt: 30,
  alert: { kind: 'Waiting', sequence: 9, count: 1 },
}

const failure = {
  ...current,
  id: ThreadId.make('failure'),
  title: 'Broken build',
  status: 'Failed',
  alert: { kind: 'Failed', sequence: 7, reason: 'InvalidRequest', paused: false },
  unseenFailure: true,
  lastActivityAt: 20,
} as const

const done: ThreadSummary = {
  ...current,
  id: ThreadId.make('done'),
  title: 'Release notes',
  status: 'Done',
  alert: { kind: 'Done', sequence: 3 },
  lastActivityAt: 10,
}

const workspace = { preview: false, threads: [current, done, failure, waiting] }
const scene = () => threadScene(workspace)(threadDetail(current)).expectMount(blankEditor)
const inbox = HtmlLocator.role('button', { name: /^Inbox/ })

const archived = () =>
  scene().childEmit(Menu, 'sidebar-view-menu', MenuEvents.Picked({ value: 'Archived' }))

test('bulk reads use only the matching live result sequence, never a question or seen failure', () => {
  const targets: ReadonlyArray<ThreadSummary> = [
    { ...waiting, alert: { kind: 'Waiting', sequence: 9, count: 1 } },
    { ...done, alert: failure.alert },
    { ...failure, unseenFailure: false },
    { ...done, archivedAt: 1 },
    { ...failure, coordinator: done.id },
    failure,
    done,
  ]

  expect(targets.flatMap((thread) => threadReadRequest(thread) ?? [])).toEqual([
    { id: ThreadId.make('failure'), sequence: 7 },
    { id: ThreadId.make('done'), sequence: 3 },
  ])
})

test('an old detail cannot acknowledge, hide or inherit the seen flag of a different failure', () => {
  const latest = { ...failure, alert: { ...failure.alert, sequence: 8 } }
  const stale = { ...threadDetail(failure), sequence: 7 }
  const listed = { preview: false, threads: [latest] }

  expect(viewedThreadRead(stale, latest)).toBeUndefined()
  expect(viewedThreadRead(stale, { ...failure, unseenFailure: false })).toBeUndefined()

  const running: ThreadSummary = {
    ...current,
    id: failure.id,
    status: 'Running',
    lastActivityAt: 21,
  }

  expect(viewedThreadRead(stale, running)).toBeUndefined()

  const story = Story.start(AppNoDeps, { selected: failure.id })
    .loaded('workspace', listed)
    .loaded('thread', { ...stale, unseenFailure: false })

  expect(story.subscriptions).toContain('attention-1')

  story
    .loaded('thread', { ...threadDetail(latest), sequence: 8, unseenFailure: false })
    .send(AppMessage.ChangedWindowFocus({ focused: false }))

  expect(story.subscriptions).toContain('attention-0')
})

test('lists the live queue by what it needs and drops results seen elsewhere', () => {
  const view = scene()
    .click(inbox)
    .loaded('inboxPreviews', [
      { id: waiting.id, kind: 'Waiting', sequence: 9, text: 'Which version?' },
      { id: done.id, kind: 'Done', sequence: 2, text: 'An older result' },
    ])

  const listed = () => view.all(Locator.className('inbox-row')).map((row) => Locator.textOf(row))

  expect(listed()).toEqual([
    'Pick a versionWhich version?Two',
    'Broken buildThe provider rejected the request.One'.replace('The provider', 'Codex'),
    'Release notesFinishedOne',
  ])

  view.loaded('workspace', {
    preview: false,
    threads: [current, { ...failure, unseenFailure: false }, waiting],
  })

  expect(listed()).toEqual(['Pick a versionWhich version?Two'])

  view
    .expect(inbox)
    .toHaveText('Inbox1')
    .keepPending('inboxPreviews')
    .click(inbox)
    .childEmit(Menu, 'sidebar-view-menu', MenuEvents.Picked({ value: 'Activity' }))
    .expect(
      Locator.inside(
        HtmlLocator.role('complementary', { name: 'Workspace' }),
        HtmlLocator.role('button', { name: /^Broken build(?! options)/ }),
      ),
    )
    .toHaveAttribute('data-status', 'Failed')
})

const sidebarRow = (name: RegExp) =>
  Locator.inside(Locator.className('thread-item'), HtmlLocator.role('button', { name }))

test('names a triaged row by its excerpt but never repeats the status its description announces', () => {
  const view = scene()
    .click(inbox)
    .loaded('inboxPreviews', [
      { id: waiting.id, kind: 'Waiting', sequence: 9, text: 'Which version?' },
    ])
    .click(Locator.attr('data-inbox-thread', waiting.id))
    .resolve(RememberThread, undefined)
    .loaded('recentThread', null)
    .keepPending('thread')

  view
    .expect(sidebarRow(/^Pick a version.*Which version\?$/))
    .toHaveAttribute('aria-description', 'Two, Waiting for you · 1 question')
    .expect(sidebarRow(/^Release notes$/))
    .toHaveAttribute('aria-description', 'One, Finished')
})

const tooltip = (title: string) =>
  Locator.and(Locator.className('thread-row'), Locator.attr('title', title))

test('gives the full title of a row in a tooltip only where no preview card can open', () => {
  scene()
    .expect(tooltip('Current'))
    .toExist()
    .expect(tooltip('Release notes'))
    .toBeAbsent()
    .given((model) => ({ ...model, overlaidSidebar: true }))
    .expect(tooltip('Release notes'))
    .toExist()
})

test('seeing a question does not clear attention until the live conversation leaves Waiting', () => {
  const story = Story.start(AppNoDeps, { selected: waiting.id })
    .loaded('workspace', workspace)
    .loaded('thread', threadDetail(waiting))

  expect(story.subscriptions).toContain('attention-3')

  story.loaded('thread', { ...threadDetail(waiting), status: 'Running' })

  expect(story.subscriptions).toContain('attention-2')
})

test('global steps from the Inbox start triage at the first item before its detail arrives', () => {
  const view = scene().click(inbox).keepPending('inboxPreviews')

  const shortcut = (key: string) =>
    view.fireDocument('keydown', { key, alt: true, shift: true, editable: true })

  shortcut('ArrowDown').expectExact(RememberThread.make({ id: waiting.id }))

  view.resolve(RememberThread, undefined).loaded('recentThread', null).keepPending('thread')

  shortcut('ArrowDown').expectExact(RememberThread.make({ id: failure.id }))

  view.resolve(RememberThread, undefined).loaded('recentThread', null).keepPending('thread')

  shortcut('ArrowUp').expectExact(RememberThread.make({ id: waiting.id }))
})

test('jumps to waiting and unread coordinators even from Archived', () => {
  archived()
    .fireDocument('keydown', { key: 'ArrowLeft', alt: true, shift: true })
    .expectExact(RememberThread.make({ id: waiting.id }))

  archived()
    .fireDocument('keydown', { key: 'ArrowRight', alt: true, shift: true })
    .expectExact(RememberThread.make({ id: done.id }))
})

test('marks every result in the Inbox seen, never a question', () => {
  scene()
    .click(inbox)
    .keepPending('inboxPreviews')
    .click(HtmlLocator.role('button', { name: 'Mark results as seen' }))
    .expectExact(
      issued(MarkThreadRead.make({ id: failure.id, sequence: 7 })),
      issued(MarkThreadRead.make({ id: done.id, sequence: 3 })),
    )
})

test('settles reversed read replies in one Inbox batch on their own threads', () => {
  const readFailure = issued(MarkThreadRead.make({ id: failure.id, sequence: 7 }))
  const readDone = issued(MarkThreadRead.make({ id: done.id, sequence: 3 }))

  const view = scene()
    .click(inbox)
    .keepPending('inboxPreviews')
    .click(HtmlLocator.role('button', { name: 'Mark results as seen' }))
    .expectExact(readFailure, readDone)
    .keepPending(readFailure)

  const outcomes = () => view.all(Locator.className('bulk-thread-items')).map(Locator.textOf)

  view.fail(readDone, new WorkspaceError({ reason: 'Unavailable' }))

  expect(outcomes()).toEqual(['Release notesCould not change this thread. Try again.'])

  view.resolve(readFailure, Component.noop)

  expect(outcomes()).toEqual(['Release notesCould not change this thread. Try again.'])
})

test('Inbox bulk reads skip a pending mark unread but not an unrelated pin', () => {
  const seen = { ...failure, unseenFailure: false }

  threadScene({ preview: false, threads: [current, seen, done] })(threadDetail(current))
    .expectMount(blankEditor)
    .childEmit(Menu, 'thread-menu-failure', MenuEvents.Picked({ value: 'MarkUnread' }))
    .keepPending(MarkThreadUnread)
    .childEmit(Menu, 'thread-menu-done', MenuEvents.Picked({ value: 'Pin' }))
    .keepPending(PinThread)
    .click(inbox)
    .keepPending('inboxPreviews')
    .click(HtmlLocator.role('button', { name: 'Mark results as seen' }))
    .expectExact(
      MarkThreadUnread,
      PinThread,
      issued(MarkThreadRead.make({ id: done.id, sequence: 3 })),
    )
})
