import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { AsyncResult } from 'effect/reactivity'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage, initialModel } from './app-state.ts'
import { archiveAdvance } from './app-thread-navigation.ts'
import { AppNoDeps } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { ArchiveThread, UnarchiveThread } from './workspace/components/ThreadArchive.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const first: ThreadSummary = {
  id: ThreadId.make('thread-first'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const second: ThreadSummary = {
  ...first,
  id: ThreadId.make('thread-second'),
  title: 'Draft release notes',
}

const third: ThreadSummary = { ...first, id: ThreadId.make('thread-third'), title: 'Ship it' }

const archived = (thread: ThreadSummary) => ({ ...thread, archivedAt: 2000 })

const removed = {
  revision: 8,
  worktree: { _tag: 'Removed', path: '/work/worktrees/release' },
} as const

const storyOf = (threads: ReadonlyArray<ThreadSummary>, selected: ThreadSummary) =>
  Story.start(AppNoDeps, { selected: selected.id })
    .loaded('workspace', { threads, preview: false })
    .loaded('thread', threadDetail(selected))

test('opens the thread below immediately, then the one above, whether the list or the reply arrives first', () => {
  const story = storyOf([first, second, third], second)

  story
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .expectExact(ArchiveThread, RememberThread.make({ id: third.id, replace: true }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))
    .loaded('workspace', {
      threads: [first, archived(second), third],
      preview: false,
      archiveRevision: 8,
    })
    .resolve(ArchiveThread, removed)
    .expectExact(RememberThread.make({ id: third.id, commitFrom: second.id }))
    .resolve(RememberThread, undefined)
    .expectNone()

  expect(story.model.selected).toBe(third.id)

  story
    .send(AppMessage.RequestedArchive({ id: third.id }))
    .expectExact(ArchiveThread, RememberThread.make({ id: first.id, replace: true }))
    .resolve(RememberThread, undefined)
    .resolve(ArchiveThread, { ...removed, revision: 9 })
    .expectExact(RememberThread.make({ id: first.id, commitFrom: third.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(first))
    .loaded('workspace', {
      threads: [first, archived(second), archived(third)],
      preview: false,
      archiveRevision: 9,
    })
    .expectNone()

  expect(story.model.selected).toBe(first.id)
})

test('opens New chat in the project of the last open thread that the user archives', () => {
  const story = storyOf([first], first)

  story.send(AppMessage.RequestedArchive({ id: first.id })).expectExact(ArchiveThread)

  expect([story.model.composing, story.model.chatProject]).toEqual([true, '/work/harness'])

  story.resolve(ArchiveThread, removed)

  expect([story.model.composing, story.model.chatProject, story.pending]).toEqual([
    true,
    first.project,
    [],
  ])
})

test('stays on the thread that the user opened while the archive was pending', () => {
  const story = storyOf([first, second, third], first)

  story
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .resolve(RememberThread, undefined)
    .keepPending(ArchiveThread)
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.PickedThread({ id: third.id }))
    .expectExact(ArchiveThread, RememberThread.make({ id: third.id }))
    .resolve(RememberThread, undefined)
    .resolve(ArchiveThread, removed)
    .expectNone()
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(issued(UnarchiveThread.make({ id: first.id })))

  expect(story.model.selected).toBe(third.id)
})

test('keeps the initial default selection during a sidebar archive while its detail is loading', () => {
  const story = Story.start(AppNoDeps, { selected: null })
    .loaded('workspace', { threads: [first, second, third], preview: false })
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .loaded('workspace', {
      threads: [third, first, archived(second)],
      preview: false,
      archiveRevision: 8,
    })
    .resolve(ArchiveThread, removed)
    .expectNone()

  expect(story.model.selected).toBe(first.id)
})

test('skips pending sidebar archives and keeps Undo for the newest archive when replies arrive out of order', () => {
  const fourth = { ...first, id: ThreadId.make('thread-fourth'), title: 'Tidy up' }
  const story = storyOf([first, second, third, fourth], first)

  story
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .keepPending(ArchiveThread)
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .expectExact(
      issued(ArchiveThread.make({ id: second.id })),
      issued(ArchiveThread.make({ id: first.id })),
      RememberThread.make({ id: third.id, replace: true }),
    )
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))
    .keepPending(ArchiveThread)
    .send(AppMessage.RequestedArchive({ id: fourth.id }))
    .expectExact(
      issued(ArchiveThread.make({ id: second.id })),
      issued(ArchiveThread.make({ id: first.id })),
      issued(ArchiveThread.make({ id: fourth.id })),
    )
    .resolve(issued(ArchiveThread.make({ id: second.id })), removed)
    .resolve(issued(ArchiveThread.make({ id: fourth.id })), removed)
    .resolve(issued(ArchiveThread.make({ id: first.id })), removed)
    .expectExact(RememberThread.make({ id: third.id, commitFrom: first.id }))
    .resolve(RememberThread, undefined)
    .expectNone()
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(issued(UnarchiveThread.make({ id: fourth.id })))

  expect(story.model.selected).toBe(third.id)
})

const scene = threadScene({ threads: [first, second, third], preview: false })

const archivedNotice = (title: string) => Locator.text(`Archived ${title}`)
const undo = HtmlLocator.role('button', { name: 'Undo' })
const row = (thread: ThreadSummary) => HtmlLocator.role('button', { name: thread.title })
const refused = new WorkspaceError({ reason: 'OpenRun' })

test('does not roll back a manual trip away and back to the optimistic destination', () => {
  const story = storyOf([first, second, third], first)

  story
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .resolve(RememberThread, undefined)
    .keepPending(ArchiveThread)
    .loaded('thread', threadDetail(second))
    .send(AppMessage.SteppedThread({ step: 'Next' }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))
    .send(AppMessage.RestoredThreadFromHistory({ id: second.id }))
    .fail(ArchiveThread, refused)
    .expectNone()

  expect([story.model.selected, story.model.archives[first.id]?.error]).toEqual([
    second.id,
    'OpenRun',
  ])
})

test('does not close a manually started chat when the last thread refuses to archive', () => {
  const story = storyOf([first], first)

  story
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .keepPending(ArchiveThread)
    .send(AppMessage.StartedChat({ project: '/work/other' }))
    .fail(ArchiveThread, refused)

  expect([story.model.composing, story.model.chatProject]).toEqual([true, '/work/other'])
})

test('restores a refused row without reopening it after a trip through Settings', () => {
  const story = storyOf([first, second], first)
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .resolve(RememberThread, undefined)
    .keepPending(ArchiveThread)
    .loaded('thread', threadDetail(second))
    .send(AppMessage.OpenedSettings())
    .send(AppMessage.ClosedSettings())
    .fail(ArchiveThread, refused)
    .expectNone()

  expect(story.model.selected).toBe(second.id)
  expect(story.model.archives[first.id]).toMatchObject({ target: null, error: 'OpenRun' })
})

test('falls back to the archived project when another client archives the destination', () => {
  const other = { ...second, project: '/other' }

  const story = storyOf([first, other], first)
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .resolve(RememberThread, undefined)
    .keepPending(ArchiveThread)
    .loaded('thread', threadDetail(other))
    .loaded('workspace', {
      threads: [archived(first), archived(other)],
      preview: false,
      archiveRevision: 8,
    })
    .resolve(ArchiveThread, removed)
    .expectExact(RememberThread.make({ id: first.id, replace: true }))

  expect([story.model.composing, story.model.chatProject]).toEqual([true, '/work/harness'])
})

const consecutiveArchives = () =>
  storyOf([first, second, third], first)
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .resolve(RememberThread, undefined)
    .keepPending(ArchiveThread)
    .loaded('thread', threadDetail(second))
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))

test('reopens the second thread on Undo when consecutive advances succeed in order', () => {
  const story = consecutiveArchives()
    .resolve(issued(ArchiveThread.make({ id: first.id })), removed)
    .resolve(issued(ArchiveThread.make({ id: second.id })), removed)
    .expectExact(RememberThread.make({ id: third.id, commitFrom: second.id }))
    .resolve(RememberThread, undefined)
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(
      issued(UnarchiveThread.make({ id: second.id })),
      RememberThread.make({ id: second.id }),
    )

  expect(story.model.selected).toBe(second.id)
})

test('reopens the first archive on Undo after the second advance rolls back', () => {
  const story = consecutiveArchives()
    .fail(issued(ArchiveThread.make({ id: second.id })), refused)
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(second))
    .resolve(issued(ArchiveThread.make({ id: first.id })), removed)
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(
      issued(UnarchiveThread.make({ id: first.id })),
      RememberThread.make({ id: first.id }),
    )

  expect(story.model.selected).toBe(first.id)
})

test('rolls back only the latest advance when consecutive archives fail', () => {
  const story = storyOf([first, second, third], first)

  story
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .resolve(RememberThread, undefined)
    .keepPending(ArchiveThread)
    .loaded('recentThread', null)
    .keepPending('thread')
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .resolve(RememberThread, undefined)
    .fail(issued(ArchiveThread.make({ id: first.id })), refused)
    .expectExact(issued(ArchiveThread.make({ id: second.id })))

  expect(story.model.selected).toBe(third.id)

  story
    .fail(ArchiveThread, refused)
    .expectExact(RememberThread.make({ id: second.id, replace: true }))

  expect(story.model.selected).toBe(second.id)
})

test('keeps the advance through a concurrent sidebar refusal and offers Undo for the successful archive', () => {
  const story = storyOf([first, second, third], first)

  story
    .send(AppMessage.RequestedArchive({ id: first.id }))
    .resolve(RememberThread, undefined)
    .keepPending(ArchiveThread)
    .loaded('thread', threadDetail(second))
    .send(AppMessage.RequestedArchive({ id: third.id }))
    .fail(issued(ArchiveThread.make({ id: third.id })), refused)
    .resolve(issued(ArchiveThread.make({ id: first.id })), removed)
    .expectExact(RememberThread.make({ id: second.id, commitFrom: first.id }))
    .resolve(RememberThread, undefined)
    .expectNone()

  expect(story.model.selected).toBe(second.id)

  story
    .send(AppMessage.RequestedArchiveUndo())
    .expectExact(
      issued(UnarchiveThread.make({ id: first.id })),
      RememberThread.make({ id: first.id }),
    )
})

test('skips hidden rows in keyboard navigation before the live list catches up', () => {
  const story = storyOf([first, second, third], first)

  story
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .keepPending(ArchiveThread)
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .expectExact(issued(ArchiveThread.make({ id: second.id })))
    .resolve(ArchiveThread, removed)
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .expectNone()
    .send(AppMessage.SteppedThread({ step: 'Next' }))
    .expectExact(RememberThread.make({ id: third.id }))
})

test('does not open a thread on a late refusal after leaving Settings', () => {
  const story = storyOf([first, archived(second)], first)

  story
    .send(AppMessage.OpenedSettings())
    .send(AppMessage.PickedSettingsArea({ area: 'Threads' }))
    .send(AppMessage.RequestedUnarchive({ id: second.id }))
    .keepPending(UnarchiveThread)
    .send(AppMessage.ClosedSettings())
    .fail(UnarchiveThread, refused)
    .expectNone()

  expect(story.model.archives[second.id]?.error).toBe('OpenRun')
})

test('keeps the open thread when a sidebar row archives another one and undoes it in place', () => {
  scene(threadDetail(first))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .expectExact(ArchiveThread)
    .expect(row(second))
    .toBeAbsent()
    .expect(undo)
    .toBeAbsent()
    .resolve(ArchiveThread, removed)
    .expectNone()
    .loaded('workspace', { threads: [third, first, second], preview: false, archiveRevision: 7 })
    .expect(row(second))
    .toBeAbsent()
    .expect(HtmlLocator.role('heading', { name: first.title }))
    .toExist()
    .expect(archivedNotice(second.title))
    .toExist()
    .click(undo)
    .expectExact(issued(UnarchiveThread.make({ id: second.id })))
    .expect(undo)
    .toBeAbsent()
    .expect(row(second))
    .toExist()
    .keepPending(UnarchiveThread)
    .loaded('workspace', {
      threads: [third, first, archived(second)],
      preview: false,
      archiveRevision: 8,
    })
    .expect(row(second))
    .toExist()
    .resolve(UnarchiveThread, 9)
    .expect(row(second))
    .toExist()
    .loaded('workspace', { threads: [third, first, second], preview: false, archiveRevision: 9 })
    .subscription('reflected-archives', AppMessage.ReflectedArchives())
    .loaded('workspace', {
      threads: [third, first, archived(second)],
      preview: false,
      archiveRevision: 10,
    })
    .expect(row(second))
    .toBeAbsent()
})

test('respects a live unarchive after the archive appeared but before its reply', () => {
  scene(threadDetail(first))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .keepPending(ArchiveThread)
    .loaded('workspace', { threads: [first, archived(second), third], preview: false })
    .subscription('reflected-archives', AppMessage.ReflectedArchives())
    .loaded('workspace', { threads: [first, second, third], preview: false })
    .resolve(ArchiveThread, removed)
    .expect(row(second))
    .toExist()
    .expect(undo)
    .toBeAbsent()
})

test('keeps Undo visible through a delayed archive snapshot until its own revision arrives', () => {
  scene(threadDetail(first))
    .expectMount(blankEditor)
    .loaded('workspace', { threads: [first, second], preview: false, archiveRevision: 7 })
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .resolve(ArchiveThread, removed)
    .click(undo)
    .resolve(UnarchiveThread, 9)
    .loaded('workspace', { threads: [first, archived(second)], preview: false, archiveRevision: 8 })
    .expect(row(second))
    .toExist()
    .loaded('workspace', { threads: [first, second], preview: false, archiveRevision: 9 })
    .expectMount(sidebarDrag([first, second], null, AppMessage.DroppedThreads))
    .subscription('reflected-archives', AppMessage.ReflectedArchives())
    .loaded('workspace', {
      threads: [first, archived(second)],
      preview: false,
      archiveRevision: 10,
    })
    .expect(row(second))
    .toBeAbsent()
})

test('keeps a confirmed archive hidden when Undo fails before the workspace catches up', () => {
  scene(threadDetail(first))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .resolve(ArchiveThread, removed)
    .click(undo)
    .expect(row(second))
    .toExist()
    .fail(UnarchiveThread, refused)
    .expect(row(second))
    .toBeAbsent()
    .expect(undo)
    .toBeAbsent()
})

test('replaces the notice with a newer archive and hides it when its time runs out', () => {
  const shown = scene(threadDetail(first))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .resolve(ArchiveThread, removed)
    .click(HtmlLocator.role('button', { name: 'Archive Ship it' }))
    .resolve(ArchiveThread, removed)
    .expect(archivedNotice(third.title))
    .toExist()
    .expect(archivedNotice(second.title))
    .toBeAbsent()

  expect(shown.subscriptions.filter((key) => key.startsWith('archive-notice'))).toEqual([
    'archive-notice-2',
  ])

  shown
    .subscription('archive-notice-2', AppMessage.ElapsedArchiveNotice({ sequence: 2 }))
    .expect(undo)
    .toBeAbsent()
})

const archiveOpenSecond = () =>
  scene(threadDetail(second))
    .expectMount(blankEditor)
    .childEmit(
      Menu,
      'thread-options',
      MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null }),
    )
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'archive' }))
    .expectExact(ArchiveThread, RememberThread.make({ id: third.id, replace: true }))
    .resolve(RememberThread, undefined)
    .expect(row(second))
    .toBeAbsent()
    .expect(row(third))
    .toHaveAttribute('aria-current', 'true')
    .resolve(ArchiveThread, removed)
    .expectExact(RememberThread.make({ id: third.id, commitFrom: second.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .expectMount(blankEditor)
    .expect(archivedNotice(second.title))
    .toExist()

test('undoes the archive with mod+z outside an editable field only', () => {
  archiveOpenSecond()
    .fireDocument('keydown', { key: 'z', meta: true, editable: true })
    .expectIgnored()
    .fireDocument('keydown', { key: 'z', meta: true })
    .expectExact(
      issued(UnarchiveThread.make({ id: second.id })),
      RememberThread.make({ id: second.id }),
    )
    .keepPending(UnarchiveThread)
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(second))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .expectMount(blankEditor)
    .fireDocument('keydown', { key: 'z', meta: true })
    .expectIgnored()
})

test('archiving the last active thread does not open one from an open shelf', () => {
  const later: ThreadSummary = {
    ...second,
    lifecycle: { state: 'Snoozed', revision: 'later', at: 1 },
  }

  const advance = archiveAdvance(
    {
      workspace: AsyncResult.success({ preview: false, threads: [first, later] }),
      thread: AsyncResult.initial(),
    },
    { ...initialModel(defaultPreferences, null, {}), selected: first.id, openShelves: ['Snoozed'] },
    null,
    first.id,
  )

  expect(advance).toMatchObject({ next: null })
})
