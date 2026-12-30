import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { AnnounceThread } from './settings/announce-thread.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { answered, otherId, otherThread, parentId, parentThread } from './side-chats.test-utils.ts'
import { ImageKey } from './workspace/attachment-draft.ts'
import { DeleteThread, GetThreadDeletion } from './workspace/components/ThreadDeletion.ts'
import { UploadImage } from './workspace/components/UploadImage.ts'
import { shownPrompt } from './workspace/deletion-prompts.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { RemoveSideChat, UpdateSideChat } from './workspace/side-chat-commands.ts'
import { sideChatsOf, sideStatuses } from './workspace/side-chats.ts'
import { newSideStart } from './workspace/side-start.ts'

const id = ThreadId.make('side')

const chat: ThreadDetail = {
  ...otherThread,
  id,
  title: 'Why half to even?',
  coordinator: parentId,
  sideChat: { access: 'ReadOnly' },
}

const started = (side: ThreadDetail = chat) =>
  Story.start(AppNoDeps, {
    selected: parentId,
    initialPreferences: { ...defaultPreferences, inAppNotifications: true },
  })
    .loaded('workspace', { preview: false, threads: [parentThread, side, otherThread] })
    .loaded('thread', parentThread)

const asked = (key: string) =>
  AppMessage.StartedSideChat({
    parent: parentId,
    id: ThreadId.make(key),
    asked: InputId.make(`input-${key}`),
  })

const typed = AppMessage.EditedDraft({
  id: parentId,
  message: { text: '/btw Why?', mentions: [] },
  caret: null,
})

const sideDrafts = ({ drafts }: { readonly drafts: Readonly<Record<string, { side: unknown }>> }) =>
  Object.keys(drafts).filter((key) => drafts[key]?.side)

test('one question makes one side chat, and only once its image is uploaded', () => {
  const twice = started().send(typed).send(asked('first')).send(asked('second'))

  expect(sideDrafts(twice.model)).toEqual(['first'])

  const file = new File(['image'], 'chart.png', { type: 'image/png' })

  const uploading = started()
    .send(typed)
    .send(AppMessage.AddedImages({ id: parentId, images: [{ key: ImageKey.make('chart'), file }] }))
    .keepPending(UploadImage)
    .send(asked('early'))

  expect(sideDrafts(uploading.model)).toEqual([])

  expect(uploading.model.drafts[parentId]?.message.text).toBe('/btw Why?')
})

test('a side chat takes one change and one deletion at a time', () => {
  const allow = AppMessage.RequestedSideChange({
    id,
    change: { _tag: 'SetAccess', access: 'Edits' },
  })

  started().send(allow).keepPending(UpdateSideChat).send(allow).expectExact(UpdateSideChat)

  started()
    .send(AppMessage.RequestedSideDeletion({ id }))
    .send(AppMessage.ConfirmedSideDeletion())
    .keepPending(RemoveSideChat)
    .send(AppMessage.ConfirmedSideDeletion())
    .expectExact(RemoveSideChat)
})

test('an open run holds the access of its side chat while it waits or pauses', () => {
  const paused = {
    kind: 'Failed',
    sequence: 2,
    paused: true,
    reason: 'ProviderUnavailable',
  } as const

  const runs: ReadonlyArray<Partial<ThreadDetail>> = [
    { status: 'Running' },
    { status: 'Waiting' },
    { status: 'Failed', alert: paused },
  ]

  for (const open of runs) {
    for (const access of ['ReadOnly', 'Edits'] as const) {
      const story = started({ ...chat, ...open })
        .send(AppMessage.RequestedSideChange({ id, change: { _tag: 'SetAccess', access } }))
        .expectNone()

      expect(story.model.sideChats.changes[id]?.error).toBe('OpenRun')
    }
  }
})

test('the access and model of a side chat change here until its first message leaves', () => {
  const picked = (model: string) =>
    AppMessage.PickedSideSettings({
      id,
      settings: {
        model,
        thinking: 'high',
        speed: 'standard',
        provider: 'Codex',
        imageInput: false,
      },
    })

  const story = started()
    .loaded('workspace', { preview: false, threads: [parentThread, otherThread] })
    .send(AppMessage.StartedSideChat({ parent: parentId, id }))
    .send(AppMessage.RequestedSideChange({ id, change: { _tag: 'SetAccess', access: 'Edits' } }))
    .send(picked('gpt-6.2-luna'))

  expect(story.model.drafts[id]?.side).toMatchObject({ access: 'Edits', model: 'gpt-6.2-luna' })

  story
    .send(AppMessage.EditedDraft({ id, message: { text: 'Why?', mentions: [] }, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('first') }))
    .send(picked('gpt-6.2-sol'))

  expect(story.model.drafts[id]).toMatchObject({ sending: true, side: { model: 'gpt-6.2-luna' } })
})

const settles = (row: ThreadDetail) =>
  Story.start(AppNoDeps, {
    selected: parentId,
    initialDrafts: [
      {
        thread: id,
        message: { text: 'Why?', mentions: [] },
        side: newSideStart(parentThread),
      },
    ],
  })
    .loaded('workspace', { preview: false, threads: [parentThread, row] })
    .loaded('thread', parentThread)
    .subscriptions.includes(`listed-side-${id}`)

test('a listed side chat gives up its start data only once it is a thread of its own', () => {
  const { coordinator: _parent, sideChat: _side, ...own } = chat

  expect([settles(chat), settles(own)]).toEqual([false, true])
})

test('a promoted side chat never pulls back a user who went elsewhere before or after the reply', () => {
  const { coordinator: _parent, sideChat: _side, ...own } = chat
  const promoted = { preview: false, threads: [parentThread, own, otherThread] }

  const asked = () =>
    started()
      .send(AppMessage.OpenedSideChat({ id }))
      .loaded('sideChat', chat)
      .send(AppMessage.RequestedSideChange({ id, change: { _tag: 'OpenAsThread' } }))
      .keepPending(UpdateSideChat)

  const left = asked()
    .send(AppMessage.PickedThread({ id: otherId }))
    .resolve(RememberThread, undefined)
    .loaded('thread', otherThread)
    .resolve(UpdateSideChat, Component.noop)
    .loaded('workspace', promoted)
    .send(AppMessage.ListedPromotedThread({ id }))

  const leftLater = asked()
    .resolve(UpdateSideChat, Component.noop)
    .send(AppMessage.PickedThread({ id: otherId }))
    .resolve(RememberThread, undefined)
    .loaded('thread', otherThread)
    .loaded('workspace', promoted)
    .send(AppMessage.ListedPromotedThread({ id }))

  const stayed = asked()
    .resolve(UpdateSideChat, Component.noop)
    .loaded('workspace', promoted)
    .send(AppMessage.ListedPromotedThread({ id }))

  const outcomes = [left, leftLater, stayed].map(({ model }) => [
    model.selected,
    model.sideChats.promoted,
  ])

  expect(outcomes).toEqual([
    [otherId, null],
    [otherId, null],
    [id, null],
  ])

  const refused = asked().fail(UpdateSideChat, new WorkspaceError({ reason: 'Busy' }))

  expect(refused.model.sideChats).toMatchObject({
    promoted: null,
    changes: { [id]: { error: 'Busy' } },
  })
})

test('a result announces nothing while its side chat is on screen', () => {
  const done = answered(chat, 'Banks round that way.')

  const announced = (opened: boolean) => {
    const story = started()
      .send(AppMessage.ObservedThreads())
      .send(opened ? AppMessage.OpenedSideChat({ id }) : AppMessage.OpenedWorkerOverview())

    if (opened) {
      story.loaded('sideChat', done)
    }

    return story
      .loaded('workspace', { preview: false, threads: [parentThread, done, otherThread] })
      .send(AppMessage.ObservedThreads())
      .pending.some(({ command }) => command.name === AnnounceThread.key)
  }

  expect([announced(false), announced(true)]).toEqual([true, false])
})

test('marks the parent for a failure of its side chat until the user reads it', () => {
  const failed = { ...chat, status: 'Failed' as const }

  expect([
    sideStatuses([parentThread, failed]).get(parentId),
    sideStatuses([parentThread, { ...failed, unseenFailure: false }]).get(parentId),
  ]).toEqual(['Failed', undefined])
})

const placed = (key: string, position: number) => ({ ...chat, id: ThreadId.make(key), position })

test('lists side chats in the order they started, whatever their IDs are', () => {
  const threads = [parentThread, placed('a', 30), placed('b', 10), placed('c', 20)]

  expect(sideChatsOf({ preview: false, threads }, {}, [], parentId).map(({ id }) => id)).toEqual([
    ThreadId.make('b'),
    ThreadId.make('c'),
    ThreadId.make('a'),
  ])
})

const deletingParent = () =>
  started()
    .send(AppMessage.OpenedSideChat({ id }))
    .loaded('sideChat', chat)
    .send(AppMessage.RequestedDelete({ id: parentId }))
    .resolve(GetThreadDeletion, { revision: 'reviewed', workers: 0, worktree: null })
    .send(AppMessage.ConfirmedDelete())
    .keepPending(DeleteThread)
    .loaded('recentThread', null)
    .loaded('thread', otherThread)

const refused = new WorkspaceError({ reason: 'Unavailable' })

test('a refused deletion of a parent brings back its open side chat', () => {
  const story = deletingParent()

  expect(story.model.workerPanel).toMatchObject({ open: false, sideChat: null })

  story.fail(DeleteThread, refused)

  expect(story.model.workerPanel).toMatchObject({
    open: true,
    view: 'SideChat',
    sideChat: { id, parent: parentId },
  })
})

test('a refused thread deletion waits behind the review of a side chat', () => {
  const story = deletingParent()
    .send(AppMessage.RequestedSideDeletion({ id }))
    .fail(DeleteThread, refused)
    .loaded('recentThread', null)
    .keepPending('thread')

  expect(shownPrompt(story.model.deletions)).toMatchObject({ _tag: 'SideChat', id })

  story.send(AppMessage.ClosedSideDeletion())

  expect(shownPrompt(story.model.deletions)).toMatchObject({
    _tag: 'Thread',
    id: parentId,
    error: refused.reason,
  })
})

test('deleting a parent takes its side chat out of the panel', () => {
  const story = started()
    .send(AppMessage.OpenedSideChat({ id }))
    .loaded('sideChat', chat)
    .send(AppMessage.DeletedThread({ id: parentId, worktree: { _tag: 'None' } }))

  expect(story.model.workerPanel).toMatchObject({
    sideChat: null,
    composer: 'Parent',
    claimsFocus: false,
    sidePlaces: {},
  })
})
