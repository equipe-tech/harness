import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { RoomError, RoomPostId, RoomId } from '@harness/contracts/room'
import type { RoomPost } from '@harness/contracts/room'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Menu, MenuEvents } from 'effect/ui/kit'
import { Scene, Story } from 'effect/ui/testing'

import { escapeMessage } from './app-escape.ts'
import { QuestionForm } from './app-question.ts'
import { blankEditor, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { asking, listing, target } from './App.room-questions.fixture.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  apiMember,
  openPage,
  releaseRoom,
  roomId,
  roomStory,
  roomWorkspace,
} from './room-posts.fixture.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import { FitComposerContext } from './workspace/components/ComposerContext.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { PanelWidth } from './workspace/components/PanelFrame.ts'
import { QuestionCard } from './workspace/components/QuestionCard.ts'
import { RoomHeading, TurnOnRoom } from './workspace/components/RoomPanel.ts'
import { sidebarDrag } from './workspace/components/SidebarDrag.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { ChangeRoom } from './workspace/room-commands.ts'
import { openedRoom, parentOwned, shownRoom } from './workspace/worker-panel.ts'

const key = '["/work","release"]'
const request = AppMessage.RequestedRoomOff({ key })
const confirm = AppMessage.ConfirmedRoomOff({ key, room: roomId, sequence: 0 })
const off = AppMessage.CaughtUpRoom({ key, room: null, total: null })
const pending = () => roomStory().send(request).send(confirm).expectExact(ChangeRoom)

const roomEditor = {
  value: { text: '', mentions: [] },
  readOnly: false,
  acceptsImages: false,
  autofocus: true,
  openOnlyIfFree: true,
  historyScope: key,
}

const latest = (sequence: number): RoomPost => ({
  sequence,
  id: RoomPostId.make(String(sequence)),
  at: 0,
  text: 'Last post',
  author: { _tag: 'User' },
  mentions: [],
})

test('requires a second confirmation for the new count and keeps the log until Off', () => {
  const scene = threadSceneWithRoom()
    .loaded('room', openPage({ room: roomId, total: 41, posts: [latest(41)], hasOlder: true }))
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: 'TurnOff' }))
    .expect(HtmlLocator.role('alertdialog'))
    .toHaveText(/all 41 posts/u)
    .click(button('Turn off room'))

  expect(scene.pending.at(-1)?.command.args).toEqual({
    project: '/work',
    group: 'release',
    action: { _tag: 'TurnOff', room: roomId, sequence: 41 },
  })

  scene
    .fail(ChangeRoom, new RoomError({ reason: 'Changed' }))
    .loaded(
      'room',
      openPage({ room: roomId, total: 42, posts: [latest(41), latest(42)], hasOlder: true }),
    )
    .expect(HtmlLocator.role('alertdialog'))
    .toHaveText(/all 42 posts/u)
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(button('Turn off room'))
    .toBeDisabled(false)
    .click(button('Turn off room'))

  expect(scene.pending.at(-1)?.command.args).toEqual({
    project: '/work',
    group: 'release',
    action: { _tag: 'TurnOff', room: roomId, sequence: 42 },
  })

  scene.resolve(ChangeRoom, Component.noop)

  expect(scene.pending.at(-1)?.command.args).toEqual({ ref: RoomHeading })

  scene
    .resolve(HtmlCommand.Focus, { found: true })
    .expect(button('Turn off room'))
    .toBeAbsent()
    .expect(button('Post to the room'))
    .toExist()
    .loaded('room', { _tag: 'Off' })
    .expect(button('Turn on room'))
    .toExist()
})

test('an open confirmation never deletes a room that replaced the one it was opened for', () => {
  const room = RoomId.make('replacement')
  const page = { total: 2, posts: [latest(1), latest(2)], hasOlder: false }

  const scene = threadSceneWithRoom()
    .loaded('room', openPage({ ...page, room: roomId }))
    .childEmit(Menu, 'room-options', MenuEvents.Picked({ value: 'TurnOff' }))
    .loaded('room', openPage({ ...page, room }))
    .click(button('Turn off room'))
    .expectNone()
    .expect(HtmlLocator.role('alert'))
    .toHaveText('New posts arrived. Check them before you turn the room off.')
    .click(button('Turn off room'))

  expect(scene.pending.at(-1)?.command.args).toEqual({
    project: '/work',
    group: 'release',
    action: { _tag: 'TurnOff', room, sequence: 2 },
  })
})

const threadSceneWithRoom = () =>
  threadScene(roomWorkspace)(threadDetail(apiMember))
    .expectMount(blankEditor)
    .click(button('Open room'))
    .resolve(HtmlCommand.Focus, { found: true })
    .mounted(PanelWidth)
    .expectMount(ChipEditor(roomEditor))

test('the first of Off and the receipt closes the dialog and the second never takes focus', () => {
  const story = pending().keepPending(ChangeRoom).loaded('room', { _tag: 'Off' }).send(off)

  expect(story.model.rooms).toMatchObject({ change: null, turningOff: null })

  story
    .resolve(HtmlCommand.Focus, { found: true })
    .fail(ChangeRoom, new RoomError({ reason: 'Changed' }))
    .expectNone()

  expect(story.model.rooms).toMatchObject({ change: null, turningOff: null })

  pending()
    .resolve(ChangeRoom, Component.noop)
    .resolve(HtmlCommand.Focus, { found: true })
    .loaded('room', { _tag: 'Off' })
    .send(off)
    .expectNone()
})

test('an external Off closes an open confirmation but never cancels turning on', () => {
  const story = roomStory().send(request)

  expect(story.model.rooms.turningOff).toBe(key)

  story.loaded('room', { _tag: 'Off' }).send(off)

  expect(story.pending.at(-1)?.command.args).toEqual({ ref: TurnOnRoom })

  story.resolve(HtmlCommand.Focus, { found: true })

  expect(story.model.rooms.turningOff).toBeNull()

  story.send(AppMessage.RequestedRoomOn({ key })).keepPending(ChangeRoom).send(off)

  expect(story.model.rooms.change).toEqual({ key, action: { _tag: 'TurnOn' }, error: null })

  story
    .fail(ChangeRoom, new RoomError({ reason: 'Split' }))
    .send(off)
    .expectNone()

  expect(story.model.rooms.change?.error).toBe('Split')
})

test('a room follows members without yielding a submitting card and leaves its draft on exit', () => {
  const a = asking('API', 3)
  const b = asking('Web', 2)
  const outside = threadDetail(apiMember)
  const room = '["/project","group"]'
  const toolCallId = ToolCallId.make('ask-Web-4')
  const draft = { text: 'Keep this', mentions: [] }

  const question = b.pendingQuestion

  if (!question) {
    throw new Error('Missing question')
  }

  const scene = Story.start(AppNoDeps, { selected: a.id })
    .loaded('workspace', listing([a, b, outside]))
    .loaded('thread', a)
    .send(AppMessage.OpenedRoom({ ...target, from: 'Thread' }))
    .resolve(HtmlCommand.Focus, { found: true })
    .loaded('room', openPage({ room: roomId, posts: [], total: 0, hasOlder: false }))
    .loaded('roomPreviews', [])
    .send(AppMessage.EditedRoomDraft({ key: room, base: null, message: draft, caret: null }))
    .send(AppMessage.ToggledRoomQuestion({ thread: b.id, sequence: 4 }))
    .loaded('memberQuestion', question)
    .send(
      AppMessage.SubmittedRoomAnswer({
        key: room,
        thread: b.id,
        toolCallId,
        inputId: InputId.make('answer'),
      }),
    )
    .send(AppMessage.PickedThread({ id: b.id }))
    .resolve(RememberThread, undefined)
    .loaded('thread', b)

  const mountedCards = () =>
    Scene.children(
      HtmlScene.start(AppNoDeps, { selected: a.id }).given(scene.model, {
        workspace: listing([a, b, outside]),
        thread: b,
        memberQuestion: question,
        room: openPage({ room: roomId, posts: [], total: 0, hasOlder: false }),
      }).view,
      QuestionCard,
    ).map(({ key }) => key)

  expect(shownRoom(scene.model.workerPanel)).toEqual(target)
  expect(scene.model.rooms.answering).toMatchObject({ thread: 'Web', toolCallId: 'ask-Web-4' })
  expect(mountedCards()).toEqual(['room:Web-ask-Web-4'])

  scene.send(AppMessage.SettledRoomAnswer({ key: room, thread: b.id, toolCallId, accepted: false }))

  expect(mountedCards()).toEqual(['Web-ask-Web-4'])

  scene.send(AppMessage.PickedThread({ id: outside.id }))

  expect(shownRoom(scene.model.workerPanel)).toBeNull()
  expect(scene.model.rooms.drafts[room]?.message).toEqual(draft)
})

test('a missing room opener returns focus to the question in the open thread', () => {
  const thread = asking('API', 1)

  const story = Story.start(AppNoDeps, { selected: thread.id })
    .loaded('workspace', listing([thread]))
    .loaded('thread', thread)
    .send(AppMessage.OpenedRoom({ ...target, from: 'Group' }))
    .resolve(HtmlCommand.Focus, { found: true })
    .keepPending('room')
    .keepPending('roomPreviews')
    .send(AppMessage.ClosedWorkerPanel())
    .resolve(HtmlCommand.Focus, { found: false })

  expect(story.pending.at(-1)?.command.args).toEqual({ ref: QuestionForm })
})

test('returning from a room focuses the composer of a worker waiting for its coordinator', () => {
  const parent = asking('API', 1)
  const { group: _group, ...detail } = asking('Audit', 2)
  const worker = { ...detail, coordinator: parent.id }

  Story.start(AppNoDeps, { selected: worker.id })
    .loaded('workspace', listing([parent, worker]))
    .loaded('thread', worker)
    .send(AppMessage.OpenedRoom({ ...target, from: 'Group' }))
    .resolve(HtmlCommand.Focus, { found: true })
    .keepPending('room')
    .keepPending('roomPreviews')
    .send(AppMessage.SwitchedChat())
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .expectExact(FocusComposer)
})

test('Escape follows the visible owner in a running thread and during triage', () => {
  const runId = RunId.make('run')
  const running = { ...threadDetail({ ...apiMember, status: 'Running' }), runId }

  const story = Story.start(AppNoDeps, {
    selected: apiMember.id,
    initialPreferences: { ...defaultPreferences, escapeStopsRun: true },
  })
    .loaded('workspace', roomWorkspace)
    .loaded('thread', running)
    .send(AppMessage.OpenedRoom({ ...releaseRoom, from: 'Group' }))

  expect(escapeMessage(story.model, running)).toBeUndefined()
  expect(escapeMessage({ ...story.model, view: 'Inbox' }, undefined)).toBeUndefined()

  story
    .resolve(HtmlCommand.Focus, { found: true })
    .keepPending('room')
    .send(AppMessage.OpenedWorkerOverview())

  expect(escapeMessage(story.model, running)).toEqual({
    _tag: 'RequestedStop',
    id: apiMember.id,
    runId,
  })
})

test('history keeps a room beside a member but reveals the thread under an overlay', () => {
  const story = roomStory().send(AppMessage.RestoredThreadFromHistory({ id: ThreadId.make('web') }))

  expect(shownRoom(story.model.workerPanel)).toEqual(releaseRoom)

  story
    .keepPending('thread')
    .keepPending('recentThread')
    .send(AppMessage.ChangedPanelOverlay({ overlaid: true }))
    .send(AppMessage.RestoredThreadFromHistory({ id: apiMember.id }))

  expect(story.model.workerPanel.open).toBe(false)
})

test('an explicit focus request is released by the room and a hidden room never traps Escape', () => {
  const workspace = { ...roomWorkspace, threads: [apiMember] }
  const initial = roomStory().model

  const panel = {
    ...openedRoom(initial.workerPanel, releaseRoom),
    claimsFocus: true,
    maximized: true,
  }

  const props = { selected: apiMember.id }

  HtmlScene.start(AppNoDeps, props)
    .given(
      { ...initial, workerPanel: panel },
      {
        workspace,
        thread: threadDetail(apiMember),
        room: openPage({ room: roomId, posts: [], total: 0, hasOlder: false }),
      },
    )
    .mounted(RailWidth)
    .mounted(PanelWidth)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .mounted(FitComposerContext)
    .expectMount(sidebarDrag([apiMember], null, AppMessage.DroppedThreads))
    .expectMount(ChipEditor({ ...roomEditor, claims: true }))
    .expectMount(
      ChipEditor({
        value: { text: '', mentions: [] },
        readOnly: false,
        acceptsImages: false,
        autofocus: true,
        owns: false,
      }),
    )
    .fire(HtmlLocator.role('complementary', { name: 'Room' }), 'focusin', { within: false })
    .expectMount(ChipEditor(roomEditor))

  const hidden: typeof initial = {
    ...initial,
    workerPanel: { ...parentOwned(panel), open: false },
    rooms: { ...initial.rooms, menu: 'Room', turningOff: key },
  }

  const closed = HtmlScene.start(AppNoDeps, props).given(hidden, {
    workspace,
    thread: threadDetail(apiMember),
  })

  closed
    .expect(HtmlLocator.role('alertdialog'))
    .toBeAbsent()
    .expect(HtmlLocator.role('menu'))
    .toBeAbsent()
    .expectMount(blankEditor)

  expect(escapeMessage({ ...hidden, view: 'Inbox' }, undefined)).toEqual(AppMessage.OpenedInbox())
})
