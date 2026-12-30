import { ThreadId } from '@harness/contracts/ids'
import type { RoomPage } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { Story } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppNoDeps } from './App.ts'
import type { SavedRoomDraft } from './workspace/saved-room-drafts.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'
import { openedRoom } from './workspace/worker-panel.ts'

export const releaseRoom = { project: '/work', group: 'release' }

export const apiMember: ThreadSummary = {
  id: ThreadId.make('api'),
  title: 'API',
  group: { id: 'release', name: 'Release' },
  status: 'Idle',
  provider: 'Codex',
  project: '/work',
  projectName: 'Work',
  lastActivityAt: null,
}

export const roomWorkspace: Workspace = {
  rooms: [releaseRoom],
  preview: false,
  threads: [
    apiMember,
    { ...apiMember, id: ThreadId.make('web'), title: 'Web' },
    { ...apiMember, id: ThreadId.make('mobile'), title: 'Mobile', starting: true },
    {
      ...apiMember,
      id: ThreadId.make('other'),
      title: 'Other',
      group: { id: 'test', name: 'Test' },
    },
  ],
}

export const openPage = (page: RoomPage): Extract<WatchedRoom, { _tag: 'Opened' }> => ({
  ...page,
  _tag: 'Opened',
  firstPage: page,
  settings: { collaboration: true },
})

export const roomStory = (initialRoomDrafts: ReadonlyArray<SavedRoomDraft> = []) =>
  Story.start(AppNoDeps, { selected: apiMember.id, initialRoomDrafts }).given(
    (model) => ({ ...model, workerPanel: openedRoom(model.workerPanel, releaseRoom) }),
    {
      workspace: roomWorkspace,
      thread: threadDetail(apiMember),
      room: openPage({ posts: [], total: 0, hasOlder: false }),
    },
  )
