import { test } from 'bun:test'

import { RoomId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Locator } from 'effect/ui/testing'

import { blankEditor, issued, threadDetail, threadScene } from '../../app-scene.test-utils.ts'
import { FollowLatestTurn } from './Conversation.ts'
import { DeleteThread, GetThreadDeletion } from './ThreadDeletion.ts'

test('reviews the last archived thread’s room again when another post precedes deletion', () => {
  const id = ThreadId.make('old')

  const active: ThreadSummary = {
    id: ThreadId.make('other'),
    title: 'Next release',
    project: '/service',
    projectName: 'Service',
    status: 'Idle',
    provider: 'Codex',
    lastActivityAt: null,
  }

  const archived = {
    ...active,
    id,
    title: 'Previous release',
    archivedAt: 1,
    group: { id: 'api', name: 'API' },
  }

  const first = {
    revision: 'a',
    workers: 0,
    worktree: null,
    room: { id: RoomId.make('room-api'), name: 'API', posts: 1 },
  }

  const next = { ...first, revision: 'b', room: { ...first.room, posts: 2 } }
  const dialog = HtmlLocator.role('alertdialog')
  const confirm = Locator.inside(dialog, HtmlLocator.role('button', { name: 'Delete thread' }))

  threadScene({ threads: [archived, active], rooms: [], preview: false })(threadDetail(archived))
    .expectMount(blankEditor)
    .childEmit(Menu, 'sidebar-view-menu', MenuEvents.Picked({ value: 'Archived' }))
    .childEmit(Menu, 'thread-menu-old', MenuEvents.Picked({ value: 'Delete' }))
    .resolve(GetThreadDeletion, first)
    .expect(dialog)
    .toHaveText(/The room of “API” and its only post go too/u)
    .click(confirm)
    .fail(
      issued(DeleteThread.make({ id, confirmed: first })),
      new WorkspaceError({ reason: 'DeletionChanged' }),
    )
    .mounted(FollowLatestTurn)
    .expectMount(blankEditor)
    .expect(confirm)
    .toBeDisabled()
    .resolve(GetThreadDeletion, next)
    .expect(dialog)
    .toHaveText(/The room of “API” and its 2 posts go too/u)
    .click(confirm)
    .expectExact(issued(DeleteThread.make({ id, confirmed: next })))
})
