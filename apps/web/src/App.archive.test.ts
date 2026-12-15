import { test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Dialog, DialogEvents, Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { issued, threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { ImageKey } from './workspace/attachment-draft.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { CancelThreadRun } from './workspace/components/Composer.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { NewChat, NewChatEvents } from './workspace/components/NewChat.ts'
import { ArchiveThread, UnarchiveThread } from './workspace/components/ThreadArchive.ts'
import { DeleteThread, GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { ChipTarget, emptyMessage } from './workspace/message-draft.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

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

const scene = (selected: ThreadId) =>
  HtmlScene.start(AppNoDeps, { selected })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary, archivedSummary], preview: false })
    .loaded('thread', threadDetail(selected === id ? summary : archivedSummary))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)

const sidebarRow = (title: string) =>
  Locator.inside(
    HtmlLocator.role('complementary', { name: 'Workspace' }),
    HtmlLocator.role('button', { name: title }),
  )

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const heading = (name: string) => HtmlLocator.role('heading', { name })
const archiveOption = HtmlLocator.role('menuitem', { name: 'Archive' })
const unarchiveOption = HtmlLocator.role('menuitem', { name: 'Unarchive' })
const openOptions = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })

test('lists an archived thread only in the Archived view and keeps its composer to unarchive it', () => {
  scene(archivedId)
    .expect(sidebarRow('Old release notes'))
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: 'Archived' }))
    .expect(sidebarRow('Old release notes'))
    .toExist()
    .expect(sidebarRow('Fix the composer'))
    .toBeAbsent()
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

test('offers the same archive action in both menus while the watches catch up to unarchive', () => {
  const restored = { ...summary, id: archivedId, title: archivedSummary.title }
  const archiveRow = HtmlLocator.role('button', { name: 'Archive Old release notes' })

  scene(archivedId)
    .childEmit(Menu, 'thread-options', openOptions)
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'unarchive' }))
    .expect(sidebarRow(restored.title))
    .toExist()
    .expect(archiveRow)
    .toBeAbsent()
    .resolve(UnarchiveThread, 11)
    .expect(archiveRow)
    .toExist()
    .childEmit(Menu, 'thread-options', openOptions)
    .expect(archiveOption)
    .toExist()
    .loaded('workspace', { threads: [summary, restored], preview: false, archiveRevision: 11 })
    .subscription('reflected-archives', AppMessage.ReflectedArchives())
    .expect(archiveOption)
    .toExist()
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'archive' }))
    .expectExact(ArchiveThread, RememberThread.make({ id, replace: true }))
})

test('archives the selected thread from Thread options and opens New chat in its project', () => {
  scene(id)
    .childEmit(Menu, 'thread-options', openOptions)
    .expect(archiveOption)
    .toExist()
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'archive' }))
    .expectExact(ArchiveThread)
    .expect(heading('New chat'))
    .toExist()
    .resolve(ArchiveThread, { _tag: 'Removed', path: '/work/worktrees/fix-the-composer' })
    .expect(heading('New chat'))
    .toExist()
})

test('archives a sidebar row in place and opens the thread when the server refuses', () => {
  const other = { ...summary, id: ThreadId.make('thread-other'), title: 'Draft release notes' }

  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary, other], preview: false })
    .loaded('thread', threadDetail(summary))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Archive Draft release notes' }))
    .expectExact(ArchiveThread)
    .expect(sidebarRow(other.title))
    .toBeAbsent()
    .expect(HtmlLocator.role('heading', { name: 'Fix the composer' }))
    .toExist()
    .fail(ArchiveThread, new WorkspaceError({ reason: 'OpenRun' }))
    .expectExact(RememberThread.make({ id: other.id }))
    .expect(sidebarRow(other.title))
    .toHaveAttribute('aria-current', 'true')
    .expect(HtmlLocator.role('heading', { name: 'Draft release notes' }))
    .toExist()
    .loaded('thread', threadDetail(other))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Stop the run before you archive this thread.')
})

const deletionDialog = HtmlLocator.role('alertdialog', { name: 'Delete this thread?' })
const deleteButton = HtmlLocator.role('button', { name: 'Delete thread' })
const confirmDelete = Locator.inside(deletionDialog, deleteButton)
const worktreePath = '/work/worktrees/fix-the-composer'

const openDeletion = () =>
  scene(id)
    .childEmit(Menu, 'thread-options', openOptions)
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'delete' }))
    .expectExact(issued(GetThreadDeletion.make({ id })))

test('warns about every loss, asks again when the impact changes, and leaves the thread on success', () => {
  const both = {
    revision: 'first-revision',
    workers: 2,
    worktree: {
      path: worktreePath,
      state: 'Removable' as const,
      losses: ['UncommittedChanges' as const, 'UnreachableCommits' as const],
      changes: { paths: ['src/editor.ts', 'notes.txt'], remaining: 0 },
    },
  }

  const dirty = {
    ...both,
    revision: 'updated-revision',
    worktree: {
      ...both.worktree,
      losses: ['UncommittedChanges' as const],
      changes: { paths: ['draft.patch'], remaining: 0 },
    },
  }

  openDeletion()
    .expect(confirmDelete)
    .toBeDisabled(true)
    .resolve(GetThreadDeletion, both)
    .expect(Locator.inside(deletionDialog, Locator.text('src/editor.ts')))
    .toExist()
    .expect(Locator.text('Ignored files in this worktree are also deleted.'))
    .toExist()
    .expect(Locator.text("Its messages, runs, and 2 workers go with it. This can't be undone."))
    .toExist()
    .expect(
      Locator.text(
        'Harness removes the worktree with its uncommitted changes and commits that no branch holds.',
      ),
    )
    .toExist()
    .click(confirmDelete)
    .expectExact(issued(DeleteThread.make({ id, confirmed: both })))
    .fail(DeleteThread, new WorkspaceError({ reason: 'DeletionChanged' }))
    .expectExact(issued(GetThreadDeletion.make({ id })))
    .expect(Locator.inside(deletionDialog, HtmlLocator.role('alert')))
    .toHaveText('This thread changed. Review it and confirm again.')
    .expect(confirmDelete)
    .toBeDisabled(true)
    .resolve(GetThreadDeletion, dirty)
    .expect(Locator.inside(deletionDialog, Locator.text('src/editor.ts')))
    .toBeAbsent()
    .expect(Locator.inside(deletionDialog, Locator.text('draft.patch')))
    .toExist()
    .expect(
      Locator.text(
        'Harness removes the worktree with its uncommitted changes and keeps its branch.',
      ),
    )
    .toExist()
    .click(confirmDelete)
    .expectExact(issued(DeleteThread.make({ id, confirmed: dirty })))
    .fail(DeleteThread, new WorkspaceError({ reason: 'OpenRun' }))
    .expect(Locator.inside(deletionDialog, HtmlLocator.role('alert')))
    .toHaveText('Stop the run before you delete this thread.')
    .click(confirmDelete)
    .expectExact(issued(DeleteThread.make({ id, confirmed: dirty })))
    .resolve(DeleteThread, { _tag: 'Removed', path: worktreePath })
    .expect(deletionDialog)
    .toBeAbsent()
})

test('tells the user when deletion keeps a worktree that the dialog said it would remove', () => {
  const clean = {
    revision: 'clean-revision',
    workers: 0,
    worktree: { path: worktreePath, state: 'Removable' as const, losses: [] },
  }

  const kept = HtmlLocator.role('alertdialog', { name: 'Thread deleted' })

  openDeletion()
    .resolve(GetThreadDeletion, clean)
    .expect(
      Locator.text('Harness removes the worktree and may remove its unused automatic branch.'),
    )
    .toExist()
    .click(confirmDelete)
    .expectExact(issued(DeleteThread.make({ id, confirmed: clean })))
    .resolve(DeleteThread, { _tag: 'Kept', path: worktreePath, reason: 'Shared' })
    .expect(
      Locator.inside(
        kept,
        Locator.text('Harness kept the worktree because another thread started to use it.'),
      ),
    )
    .toExist()
    .expect(Locator.inside(kept, HtmlLocator.role('button', { name: 'Close' })))
    .toExist()
    .childEmit(Dialog, 'thread-deletion', DialogEvents.RequestedClose({ reason: 'close-press' }))
    .expect(kept)
    .toBeAbsent()
})

test('replaces a failed archive notice with the result of a later Stop', () => {
  const runId = RunId.make('failed-run')
  const failed = { ...threadDetail(summary), status: 'Failed' as const, runId }

  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary], preview: false })
    .loaded('thread', failed)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .childEmit(Menu, 'thread-options', openOptions)
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'archive' }))
    .expectExact(ArchiveThread)
    .fail(ArchiveThread, new WorkspaceError({ reason: 'OpenRun' }))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Stop the run before you archive this thread.')
    .click(HtmlLocator.role('button', { name: 'Stop run' }))
    .expectExact(CancelThreadRun)
    .fail(CancelThreadRun, new WorkspaceError({ reason: 'Busy' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Another process is changing this run. Try again in a moment.')
})

test('replaces a failed archive notice with the rejection of an image pasted into the draft', () => {
  const note = new File(['note'], 'note.txt', { type: 'text/plain' })
  const pasted = ChipTarget.Image({ key: ImageKey.make('note'), file: note })

  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary], preview: false })
    .loaded('thread', { ...threadDetail(summary), imageInput: true })
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(
      ChipEditor({ value: emptyMessage, readOnly: false, acceptsImages: true, autofocus: true }),
    )
    .childEmit(Menu, 'thread-options', openOptions)
    .childEmit(Menu, 'thread-options', MenuEvents.Picked({ value: 'archive' }))
    .expectExact(ArchiveThread)
    .fail(ArchiveThread, new WorkspaceError({ reason: 'OpenRun' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Stop the run before you archive this thread.')
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: 'note.txt ', mentions: [{ start: 0, end: 8, target: pasted }] },
      caret: null,
    })
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Attach a PNG, JPEG, GIF, or WebP image.')
})

test('leaves a thread that another tab deleted and keeps a new thread until the list shows it', () => {
  const other = { ...summary, id: ThreadId.make('thread-other'), title: 'Draft release notes' }
  const fresh = { ...summary, id: ThreadId.make('thread-fresh'), title: 'Start the release' }

  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [summary, other], preview: false })
    .loaded('thread', threadDetail(summary))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .click(sidebarRow('Draft release notes'))
    .expectExact(RememberThread)
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(other))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(heading('Draft release notes'))
    .toExist()
    .loaded('workspace', { threads: [summary], preview: false })
    .loaded('thread', threadDetail(summary))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(heading('Fix the composer'))
    .toExist()
    .click(HtmlLocator.role('button', { name: 'New chat' }))
    .childEmit(NewChat, 'new-chat-0', NewChatEvents.Submitted({ inputId: InputId.make('first') }))
    .childEmit(
      NewChat,
      'new-chat-0',
      NewChatEvents.Created({
        id: fresh.id,
        pending: { inputId: InputId.make('first'), text: 'Start the release' },
      }),
    )
    .expectExact(RememberThread)
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(fresh))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(heading('Start the release'))
    .toExist()
    .loaded('workspace', { threads: [summary, fresh], preview: false })
    .subscription(`listed-${fresh.id}`, AppMessage.ListedCreatedThread({ id: fresh.id }))
    .loaded('workspace', { threads: [summary], preview: false })
    .loaded('thread', threadDetail(summary))
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)
    .expect(heading('Fix the composer'))
    .toExist()
})
