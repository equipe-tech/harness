import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { issued } from './app-scene.test-utils.ts'
import { InsetTimeline } from './app-sheet.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { DeleteThread, GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import { CopyText, GetThreadLocation, RevealThreadFolder } from './workspace/thread-organization.ts'
import { pinnedFirst } from './workspace/thread-summary.ts'

const blankEditor = ChipEditor({
  value: emptyMessage,
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
})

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

const detail: ThreadDetail = {
  ...active,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const scene = () =>
  HtmlScene.start(AppNoDeps, { selected: active.id })
    .mounted(RailWidth)
    .loaded('workspace', { threads: [active, other], preview: false })
    .loaded('thread', detail)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expectMount(blankEditor)

const menu = `thread-menu-${other.id}`
const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: null })
const closed = MenuEvents.RequestedClose({ reason: 'escape-key' })
const picked = (value: string) => MenuEvents.Picked({ value })

test('deletes the thread of the sidebar row and keeps the open conversation', () => {
  const impact = { revision: 'other-revision', workers: 0, worktree: null }
  const dialog = HtmlLocator.role('alertdialog', { name: 'Delete this thread?' })

  scene()
    .childEmit(Menu, menu, opened)
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'main' })
    .childEmit(Menu, menu, picked('Delete'))
    .expectExact(issued(GetThreadDeletion.make({ id: other.id })))
    .resolve(GetThreadDeletion, impact)
    .click(Locator.inside(dialog, HtmlLocator.role('button', { name: 'Delete thread' })))
    .expectExact(issued(DeleteThread.make({ id: other.id, confirmed: impact })))
    .resolve(DeleteThread, { _tag: 'None' })
    .expect(HtmlLocator.role('heading', { name: 'Fix the composer' }))
    .toExist()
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
    .childEmit(Menu, menu, picked('CopyBranch'))
    .expect(alert)
    .toHaveText('Could not copy to the clipboard.')
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'new-branch' })
    .childEmit(Menu, menu, opened)
    .expect(alert)
    .toBeAbsent()
    .resolve(GetThreadLocation, { path: '/work/harness', branch: 'new-branch' })
    .childEmit(Menu, menu, picked('CopyBranch'))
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

test('lists the latest pin first, then the other threads in their activity order', () => {
  const ordered = pinnedFirst([
    ranked('newest'),
    ranked('older-pin', 10),
    ranked('newer'),
    ranked('latest-pin', 20),
    ranked('oldest'),
  ])

  expect(ordered.map(({ title }) => title)).toEqual([
    'latest-pin',
    'older-pin',
    'newest',
    'newer',
    'oldest',
  ])
})
