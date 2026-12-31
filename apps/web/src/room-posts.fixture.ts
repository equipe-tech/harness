import { ThreadId } from '@harness/contracts/ids'
import { RoomId, RoomPostId } from '@harness/contracts/room'
import type { RoomPage, RoomPost } from '@harness/contracts/room'
import type { ThreadSummary, Workspace } from '@harness/contracts/workspace-rpc'
import { HtmlCommand } from 'effect/ui/html'
import { Story } from 'effect/ui/testing'

import { blankEditor, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { PanelWidth } from './workspace/components/PanelFrame.ts'
import { ChipTarget } from './workspace/message-draft.ts'
import type { SavedRoomDraft } from './workspace/saved-room-drafts.ts'
import type { WatchedRoom } from './workspace/services/RoomWatch.ts'
import { openedRoom } from './workspace/worker-panel.ts'

export const roomId = RoomId.make('original')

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

const post = RoomPostId.make('first')
const next = RoomPostId.make('second')
const target = ChipTarget.Thread({ thread: apiMember.id })
const message = { text: '@API done', mentions: [{ start: 0, end: 4, target }] }
const request = { ...releaseRoom, room: roomId, post, ...message }

const receipt: RoomPost = {
  id: post,
  sequence: 6,
  author: { _tag: 'User' },
  text: '@API done',
  at: 1,
  mentions: [apiMember.id],
  marks: message.mentions,
  deliveries: [{ thread: apiMember.id, state: 'Sending' }],
}

const echoed: RoomPost = { ...receipt, deliveries: [{ thread: apiMember.id, state: 'Sent' }] }
const previous: RoomPost = { ...receipt, id: RoomPostId.make('older'), sequence: 5 }
const page = { room: roomId, posts: [previous], total: 5, hasOlder: true }

export const postedMessage = {
  post,
  next,
  target,
  message,
  request,
  receipt,
  echoed,
  previous,
  page,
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
      room: openPage({ room: roomId, posts: [], total: 0, hasOlder: false }),
    },
  )

export const roomEditor = {
  value: { text: '', mentions: [] },
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
  openOnlyIfFree: true,
  historyScope: '["/work","release"]',
}

export const threadSceneWithRoom = () =>
  threadScene(roomWorkspace)(threadDetail(apiMember))
    .expectMount(blankEditor)
    .click(button('Open room'))
    .resolve(HtmlCommand.Focus, { found: true })
    .mounted(PanelWidth)
    .expectMount(ChipEditor(roomEditor))
