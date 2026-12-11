import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator, Story } from 'effect/ui/testing'

import { issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { InsetTimeline } from './app-sheet.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { ArchiveThread, UnarchiveThread } from './workspace/components/ThreadArchive.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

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
const removed = { _tag: 'Removed' as const, path: '/work/worktrees/release' }

const storyOf = (threads: ReadonlyArray<ThreadSummary>, selected: ThreadSummary) =>
  Story.start(AppNoDeps, { selected: selected.id })
    .loaded('workspace', { threads, preview: false })
    .loaded('thread', threadDetail(selected))

test('opens the thread below the archived open thread, else the one above, after the archive succeeds', () => {
  const story = storyOf([first, second, third], second)

  story.send(AppMessage.RequestedArchive({ id: second.id })).expectExact(ArchiveThread)

  story
    .loaded('workspace', { threads: [first, archived(second), third], preview: false })
    .loaded('thread', threadDetail(archived(second)))
    .resolve(ArchiveThread, removed)
    .expectExact(RememberThread.make({ id: third.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))

  story.send(AppMessage.RequestedArchive({ id: third.id }))

  story
    .loaded('workspace', {
      threads: [first, archived(second), archived(third)],
      preview: false,
    })
    .loaded('thread', threadDetail(archived(third)))
    .resolve(ArchiveThread, removed)
    .expectExact(RememberThread.make({ id: first.id }))

  expect(story.model.selected).toBe(first.id)
})

test('opens New chat in the project of the last open thread that the user archives', () => {
  const story = storyOf([first], first)

  story.send(AppMessage.RequestedArchive({ id: first.id })).resolve(ArchiveThread, removed)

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
    .keepPending(ArchiveThread)
    .send(AppMessage.PickedThread({ id: third.id }))
    .expectExact(ArchiveThread, RememberThread.make({ id: third.id }))
    .resolve(RememberThread, undefined)
    .resolve(ArchiveThread, removed)
    .expectNone()

  expect(story.model.selected).toBe(third.id)
})

test('skips and keeps the plan through sidebar archives that are still pending', () => {
  const fourth = { ...first, id: ThreadId.make('thread-fourth'), title: 'Tidy up' }
  const story = storyOf([first, second, third, fourth], first)

  story
    .send(AppMessage.RequestedArchive({ id: second.id }))
    .keepPending(ArchiveThread)
    .send(AppMessage.RequestedArchive({ id: first.id }))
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
    .expectExact(RememberThread.make({ id: third.id }))
})

const scene = threadScene({ threads: [first, second, third], preview: false })

const archivedNotice = (title: string) => Locator.text(`Archived ${title}`)
const undo = HtmlLocator.role('button', { name: 'Undo' })

test('keeps the open thread when a sidebar row archives another one and undoes it in place', () => {
  scene(threadDetail(first))
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .expectExact(ArchiveThread)
    .resolve(ArchiveThread, removed)
    .expectNone()
    .expect(HtmlLocator.role('heading', { name: first.title }))
    .toExist()
    .expect(archivedNotice(second.title))
    .toExist()
    .click(undo)
    .expectExact(issued(UnarchiveThread.make({ id: second.id })))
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
    .resolve(ArchiveThread, removed)
    .expectExact(RememberThread.make({ id: third.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(third))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(archivedNotice(second.title))
    .toExist()

test('undoes the archive of the open thread from the notice and opens it again', () => {
  archiveOpenSecond()
    .click(undo)
    .expectExact(
      issued(UnarchiveThread.make({ id: second.id })),
      RememberThread.make({ id: second.id }),
    )
})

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
    .expectMount(blankEditor)
    .fireDocument('keydown', { key: 'z', meta: true })
    .expectIgnored()
})
