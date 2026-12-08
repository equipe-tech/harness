import { test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { InsetTimeline } from './app-sheet.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { ArchiveThread, UnarchiveThread } from './workspace/components/ThreadArchive.ts'
import { DeleteThread, GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'

const id = ThreadId.make('thread-active')
const archivedId = ThreadId.make('thread-archived')

const summary: ThreadSummary = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const archivedSummary: ThreadSummary = {
  ...summary,
  id: archivedId,
  title: 'Old release notes',
  archivedAt: 1000,
}

const detail = (thread: ThreadSummary): ThreadDetail => ({
  ...thread,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
})

const scene = (selected: ThreadId) =>
  HtmlScene.start(AppNoDeps, { selected })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary, archivedSummary], preview: false })
    .loaded('thread', detail(selected === id ? summary : archivedSummary))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)

const sidebarRow = (title: string) =>
  Locator.inside(
    HtmlLocator.role('complementary', { name: 'Workspace' }),
    HtmlLocator.role('button', { name: title }),
  )

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const archiveOption = HtmlLocator.role('menuitem', { name: 'Archive' })
const unarchiveOption = HtmlLocator.role('menuitem', { name: 'Unarchive' })
const openOptions = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })
const archivedStatus = Locator.and(HtmlLocator.role('status'), Locator.className('archived-notice'))

test('lists an archived thread only in the Archived view and keeps its composer to unarchive it', () => {
  scene(archivedId)
    .expect(sidebarRow('Old release notes'))
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: 'Archived' }))
    .expect(sidebarRow('Old release notes'))
    .toExist()
    .expect(sidebarRow('Fix the composer'))
    .toBeAbsent()
    .expect(archivedStatus)
    .toHaveText('This thread is archived. Send a message to unarchive it.')
    .expect(draft)
    .toExist()
    .childEmit(Menu, 'thread-options', openOptions)
    .expect(archiveOption)
    .toBeAbsent()
    .expect(unarchiveOption)
    .toExist()
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'unarchive' }))
    .expectExact(UnarchiveThread)
})

test('archives the selected thread from Thread options and states that its worktree was removed', () => {
  scene(id)
    .childEmit(Menu, 'thread-options', openOptions)
    .expect(archiveOption)
    .toExist()
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'archive' }))
    .expectExact(ArchiveThread)
    .resolve(ArchiveThread, { _tag: 'Removed', path: '/work/worktrees/fix-the-composer' })
    .loaded('thread', detail({ ...summary, archivedAt: 2000 }))
    .expect(archivedStatus)
    .toHaveText(
      'This thread is archived. Send a message to unarchive it. Harness removed its worktree and restores it when you send a message.',
    )
})

test('archives a sidebar row in place and opens the thread when the server refuses', () => {
  const other = { ...summary, id: ThreadId.make('thread-other'), title: 'Draft release notes' }

  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary, other], preview: false })
    .loaded('thread', detail(summary))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .expectExact(ArchiveThread)
    .expect(HtmlLocator.role('heading', { name: 'Fix the composer' }))
    .toExist()
    .fail(ArchiveThread, new WorkspaceError({ reason: 'OpenRun' }))
    .expect(HtmlLocator.role('heading', { name: 'Draft release notes' }))
    .toExist()
    .loaded('thread', detail(other))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Stop the run before you archive this thread.')
})

test('warns before deleting a worktree with uncommitted changes and leaves the thread on success', () => {
  const dialog = HtmlLocator.role('alertdialog', { name: 'Delete thread?' })
  const confirm = Locator.inside(dialog, HtmlLocator.role('button', { name: 'Delete' }))

  scene(id)
    .childEmit(Menu, 'thread-options', openOptions)
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'delete' }))
    .expectExact(GetThreadDeletion)
    .expect(confirm)
    .toBeDisabled(true)
    .resolve(GetThreadDeletion, {
      workers: 2,
      worktree: { path: '/work/worktrees/fix-the-composer', state: 'UncommittedChanges' },
    })
    .expect(
      Locator.text(
        "Harness permanently deletes the history of “Fix the composer” and its 2 workers. You can't undo this.",
      ),
    )
    .toExist()
    .expect(
      Locator.text(
        'Harness also deletes its worktree, including its uncommitted changes. The branch stays.',
      ),
    )
    .toExist()
    .click(confirm)
    .expectExact(DeleteThread)
    .fail(DeleteThread, new WorkspaceError({ reason: 'OpenRun' }))
    .expect(Locator.inside(dialog, HtmlLocator.role('alert')))
    .toHaveText('Stop the run before you delete this thread.')
    .click(confirm)
    .expectExact(DeleteThread)
    .resolve(DeleteThread, { _tag: 'Removed', path: '/work/worktrees/fix-the-composer' })
    .expect(dialog)
    .toBeAbsent()
})
