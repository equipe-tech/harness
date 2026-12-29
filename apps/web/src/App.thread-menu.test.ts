import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { blankEditor, issued, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { DeleteThread, GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import {
  CopyText,
  GetThreadLocation,
  MarkThreadUnread,
  PinThread,
  RevealThreadFolder,
} from './workspace/thread-organization.ts'
import { pinnedFirst } from './workspace/thread-summary.ts'

const active: ThreadSummary = {
  id: ThreadId.make('thread-active'),
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const other: ThreadSummary = {
  ...active,
  id: ThreadId.make('thread-other'),
  title: 'Release notes',
}

const detail = threadDetail(active)

const scene = () =>
  threadScene({ threads: [active, other], preview: false })(detail).expectMount(blankEditor)

const menu = `thread-menu-${other.id}`
const copyMenu = `${menu}-Copy`
const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })
const closed = MenuEvents.RequestedClose({ reason: 'escape-key' })
const picked = (value: string) => MenuEvents.Picked({ value })
const otherRow = HtmlLocator.role('button', { name: other.title })
const confirmed = HtmlLocator.role('button', { name: 'Delete thread' })
const impact = { revision: 'other-revision', workers: 0, worktree: null }

test('puts a pending pin first for both the list and the keyboard, then restores order on failure', () => {
  scene()
    .childEmit(Menu, menu, picked('Pin'))
    .expectExact(issued(PinThread.make({ id: other.id, pinned: true })))
    .expect(Locator.inside(Locator.attr('aria-posinset', '1'), otherRow))
    .toExist()
    .keepPending(PinThread)
    .fireDocument('keydown', { key: 'ArrowUp', alt: true })
    .expectExact(PinThread, RememberThread.make({ id: other.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', { ...detail, ...other })
    .mounted(FollowLatestTurn)
    .expectMount(blankEditor)
    .fail(PinThread, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(Locator.inside(Locator.attr('aria-posinset', '2'), otherRow))
    .toExist()
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not pin the thread.')
    .fireDocument('keydown', { key: 'ArrowUp', alt: true })
    .expectExact(RememberThread.make({ id: active.id }))
})

test('shows unread through stale snapshots and drops the override after a reflected update', () => {
  scene()
    .childEmit(Menu, menu, picked('MarkUnread'))
    .expect(otherRow)
    .toHaveAttribute('data-status', 'Done')
    .keepPending(MarkThreadUnread)
    .loaded('workspace', { threads: [{ ...active, title: 'Other edit' }, other], preview: false })
    .expect(otherRow)
    .toHaveAttribute('data-status', 'Done')
    .resolve(MarkThreadUnread, Component.noop)
    .loaded('workspace', { threads: [active, other], preview: false })
    .expect(otherRow)
    .toHaveAttribute('data-status', 'Done')
    .loaded('workspace', { threads: [active, { ...other, status: 'Done' }], preview: false })
    .subscription('reflected-thread-change-1', AppMessage.ReflectedThreadChange({ sequence: 1 }))
    .loaded('workspace', { threads: [active, other], preview: false })
    .expect(otherRow)
    .toHaveAttribute('data-status', 'Idle')
})

test('drops an unread mark on reopen even if its command succeeds later', () => {
  scene()
    .childEmit(Menu, menu, picked('MarkUnread'))
    .keepPending(MarkThreadUnread)
    .click(otherRow)
    .resolve(RememberThread, undefined)
    .loaded('thread', { ...detail, ...other })
    .mounted(FollowLatestTurn)
    .expectMount(blankEditor)
    .resolve(MarkThreadUnread, Component.noop)
    .expect(otherRow)
    .toHaveAttribute('data-status', 'Idle')
})

test('marks the open row unread over an idle detail without covering a subsequent run', () => {
  const row = HtmlLocator.role('button', { name: active.title })

  scene()
    .childEmit(Menu, `thread-menu-${active.id}`, picked('MarkUnread'))
    .expect(row)
    .toHaveAttribute('data-status', 'Done')
    .keepPending(MarkThreadUnread)
    .loaded('thread', { ...detail, status: 'Running' })
    .expect(row)
    .toHaveAttribute('data-status', 'Running')
    .resolve(MarkThreadUnread, Component.noop)
    .loaded('thread', detail)
    .expect(row)
    .toHaveAttribute('data-status', 'Idle')
})

test('restores the row for another review when the confirmed deletion impact changes', () => {
  scene()
    .childEmit(Menu, menu, picked('Delete'))
    .resolve(GetThreadDeletion, impact)
    .expect(otherRow)
    .toExist()
    .click(confirmed)
    .expect(otherRow)
    .toBeAbsent()
    .fail(DeleteThread, new WorkspaceError({ reason: 'DeletionChanged' }))
    .expect(otherRow)
    .toExist()
    .expect(confirmed)
    .toBeDisabled(true)
    .expectExact(issued(GetThreadDeletion.make({ id: other.id })))
})

test('a refused deletion names the open thread that blocks it and can be confirmed again', () => {
  scene()
    .childEmit(Menu, menu, picked('Delete'))
    .resolve(GetThreadDeletion, impact)
    .click(confirmed)
    .fail(DeleteThread, new WorkspaceError({ reason: 'InheritorOpenRun' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText(
      'A thread opened from one of its side chats is running or waiting for you. Stop that thread first.',
    )
    .expect(confirmed)
    .toBeDisabled(false)
    .expect(otherRow)
    .toExist()
})

test.each([
  [{ workers: 0 }, '“Release notes” will be deleted for good.'],
  [{ workers: 1 }, '“Release notes” and its worker will be deleted for good.'],
  [{ workers: 0, sideChats: 1 }, '“Release notes” and its side chat will be deleted for good.'],
  [
    { workers: 1, sideChats: 2 },
    '“Release notes” and its worker and 2 side chats will be deleted for good.',
  ],
])('the deletion of %o names what goes away', (counts, consequence) => {
  scene()
    .childEmit(Menu, menu, picked('Delete'))
    .resolve(GetThreadDeletion, { ...impact, ...counts })
    .expect(Locator.inside(HtmlLocator.role('alertdialog'), Locator.text(consequence)))
    .toExist()
})

test('deletes the thread of the sidebar row and keeps the open conversation', () => {
  const dialog = HtmlLocator.role('alertdialog', { name: 'Delete this thread?' })

  scene()
    .childEmit(Menu, menu, opened)
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'main' })
    .childEmit(Menu, menu, picked('Delete'))
    .expectExact(issued(GetThreadDeletion.make({ id: other.id })))
    .resolve(GetThreadDeletion, impact)
    .click(Locator.inside(dialog, confirmed))
    .expectExact(issued(DeleteThread.make({ id: other.id, confirmed: impact })))
    .expect(otherRow)
    .toBeAbsent()
    .expect(dialog)
    .toBeAbsent()
    .resolve(DeleteThread, { _tag: 'None' })
    .loaded('workspace', { threads: [active, other], preview: false })
    .expect(otherRow)
    .toBeAbsent()
    .fireDocument('keydown', { key: 'ArrowDown', alt: true })
    .expect(HtmlLocator.role('heading', { name: 'Fix the composer' }))
    .toExist()
})

test('leaves the open conversation once its deletion is confirmed and returns to it on a refusal', () => {
  const dialog = HtmlLocator.role('alertdialog', { name: 'Delete this thread?' })
  const openHeading = HtmlLocator.role('heading', { name: active.title })

  scene()
    .childEmit(Menu, `thread-menu-${active.id}`, picked('Delete'))
    .resolve(GetThreadDeletion, impact)
    .click(Locator.inside(dialog, confirmed))
    .expect(dialog)
    .toBeAbsent()
    .expect(openHeading)
    .toBeAbsent()
    .loaded('thread', { ...detail, ...other })
    .mounted(FollowLatestTurn)
    .expectMount(blankEditor)
    .expect(HtmlLocator.role('heading', { name: other.title }))
    .toExist()
    .fail(DeleteThread, new WorkspaceError({ reason: 'OpenRun' }))
    .loaded('thread', detail)
    .expect(openHeading)
    .toExist()
    .expect(Locator.inside(dialog, HtmlLocator.role('alert')))
    .toHaveText('Stop the run before you delete this thread.')
})

test('ignores a location from an earlier menu opening and reports a refused copy', () => {
  const alert = HtmlLocator.role('alert')

  scene()
    .childEmit(Menu, menu, opened)
    .keepPending(GetThreadLocation)
    .childEmit(Menu, menu, closed)
    .childEmit(Menu, menu, opened)
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'old-branch' })
    .keepPending(GetThreadLocation)
    .childEmit(Menu, copyMenu, opened)
    .childEmit(Menu, copyMenu, picked('CopyBranch'))
    .expect(alert)
    .toHaveText('Could not copy to the clipboard.')
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'new-branch' })
    .childEmit(Menu, menu, opened)
    .expect(alert)
    .toBeAbsent()
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'new-branch' })
    .childEmit(Menu, copyMenu, opened)
    .childEmit(Menu, copyMenu, picked('CopyBranch'))
    .expectExact(issued(CopyText.make({ text: 'new-branch' })))
    .fail(CopyText, 'Denied')
    .expect(alert)
    .toHaveText('Could not copy to the clipboard.')
    .childEmit(Menu, menu, opened)
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'new-branch' })
    .childEmit(Menu, menu, picked('Reveal'))
    .expectExact(issued(RevealThreadFolder.make({ id: other.id })))
    .fail(RevealThreadFolder, new WorkspaceError({ reason: 'NotFound' }))
    .expect(alert)
    .toHaveText('The thread folder no longer exists.')
})

const ranked = (title: string, pinnedAt?: number): ThreadSummary => ({
  ...active,
  id: ThreadId.make(title),
  title,
  ...(pinnedAt !== undefined && { pinnedAt }),
})

test('lists the pins first and keeps the saved order in both parts', () => {
  const ordered = pinnedFirst([
    ranked('newest'),
    ranked('raised-pin', 10),
    ranked('newer'),
    ranked('later-pin', 20),
    ranked('oldest'),
  ])

  expect(ordered.map(({ title }) => title)).toEqual([
    'raised-pin',
    'later-pin',
    'newest',
    'newer',
    'oldest',
  ])
})

test('copies the chosen thread reference even while its folder is loading', () => {
  scene()
    .childEmit(Menu, menu, opened)
    .keepPending(GetThreadLocation)
    .childEmit(Menu, copyMenu, opened)
    .childEmit(Menu, copyMenu, picked('CopyReference'))
    .expectExact(GetThreadLocation, issued(CopyText.make({ text: '[[thread:thread-other]]' })))
})
