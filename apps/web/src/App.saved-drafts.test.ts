import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError, WorktreeOutcome } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import {
  imageAttachment,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { roomStory, apiMember, releaseRoom } from './room-posts.fixture.ts'
import { ImageKey } from './workspace/attachment-draft.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { UploadImage } from './workspace/components/UploadImage.ts'
import { ChipTarget, emptyMessage } from './workspace/message-draft.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import { roomKey } from './workspace/room-panel.ts'
import {
  loadSavedDrafts,
  SaveDraft,
  SavedDraft,
  SaveNewChatDraft,
} from './workspace/saved-drafts.ts'
import { SaveParticipantDraft } from './workspace/saved-participant-drafts.ts'
import { SaveRoomDraft } from './workspace/saved-room-drafts.ts'

const id = ThreadId.make('thread-saved')
const file = ChipTarget.File({ path: 'src/app.ts' })
const plan = ChipTarget.Thread({ thread: ThreadId.make('plan') })
const ship = ChipTarget.Group({ group: 'ship' })

const restored = {
  text: 'Open @src/app.ts @Plan @Ship',
  mentions: [
    { start: 5, end: 16, target: file },
    { start: 17, end: 22, target: plan },
    { start: 23, end: 28, target: ship },
  ],
}

const savedArgs = (story: ReturnType<typeof Story.start<typeof AppNoDeps>>) =>
  story.pending.flatMap(({ command }) => (command.name === SaveDraft.key ? [command.args] : []))

const draftStore = SaveDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))

const pendingSave = (story: ReturnType<typeof Story.start<typeof AppNoDeps>>) => {
  story.expectExact(SaveDraft)

  return SaveDraft.make(Schema.decodeUnknownSync(SavedDraft)(story.pending[0]?.command.args)).effect
}

const reloadedDrafts = (story: Parameters<typeof pendingSave>[0]) =>
  pendingSave(story).pipe(
    Effect.andThen(loadSavedDrafts),
    Effect.provide(draftStore),
    Effect.runPromise,
  )

const newChatEdit = (text: string) =>
  AppMessage.ChangedNewChatDraft({
    draft: { ...blankNewChatDraft, message: { text, mentions: [] } },
  })

test('room edits leave the thread and New chat save deadline in place', () => {
  const key = roomKey(releaseRoom)
  const edit = AppMessage.EditedRoomDraft({ key, message: restored, caret: null, base: null })

  const story = roomStory()
    .send(AppMessage.EditedDraft({ id: apiMember.id, message: restored, caret: null }))
    .send(newChatEdit('First'))
    .send(edit)

  expect(story.subscriptions).toContain('draft-save')

  story
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
    .expectExact(SaveNewChatDraft, SaveDraft)
    .resolve(SaveDraft, Component.noop)
    .resolve(SaveNewChatDraft, Component.noop)
    .send(AppMessage.RequestedDraftFlush())
    .expectExact(SaveRoomDraft)
    .resolve(SaveRoomDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
})

test('desktop close remembers a failed thread autosave until that thread saves again', () => {
  const edit = AppMessage.EditedDraft({ id, message: restored, caret: null })

  Story.start(AppNoDeps, { selected: id })
    .keepPending('workspace')
    .send(edit)
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
    .fail(SaveDraft, 'Unsaved')
    .send(newChatEdit('Unrelated'))
    .send(AppMessage.RequestedDraftFlush())
    .resolve(SaveNewChatDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: false })
    .send(AppMessage.EditedDraft({ id, message: emptyMessage, caret: null }))
    .send(AppMessage.RequestedDraftFlush())
    .resolve(SaveDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
})

test('desktop close reports a failed New chat autosave even before another edit', () => {
  Story.start(AppNoDeps, { selected: null })
    .keepPending('workspace')
    .send(newChatEdit('First'))
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
    .fail(SaveNewChatDraft, 'Unsaved')
    .send(AppMessage.RequestedDraftFlush())
    .emitted({ _tag: 'FlushedDrafts', saved: false })
})

test('a successful newer edit supersedes an older failure during desktop close', () => {
  Story.start(AppNoDeps, { selected: null })
    .keepPending('workspace')
    .send(newChatEdit('First'))
    .send(AppMessage.RequestedDraftFlush())
    .keepPending(SaveNewChatDraft)
    .send(newChatEdit('Second'))
    .fail(SaveNewChatDraft, 'Unsaved')
    .resolve(SaveNewChatDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
})

test('a late New chat save failure does not settle a newer edit or cancel its save', () => {
  const story = Story.start(AppNoDeps, { selected: null })
    .keepPending('workspace')
    .send(newChatEdit('First'))
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
    .keepPending(SaveNewChatDraft)
    .send(newChatEdit('Second'))
    .fail(SaveNewChatDraft, 'Unsaved')

  expect(story.model.newChatSave).toBe('Dirty')

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay()).expectExact(SaveNewChatDraft)

  expect(story.pending[0]?.command.args).toMatchObject({ draft: { message: { text: 'Second' } } })
})

const sendBeforeAutosave = () =>
  Story.start(AppNoDeps, { selected: id })
    .keepPending('workspace')
    .send(AppMessage.EditedDraft({ id, message: restored, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('pending') }))
    .fail(SaveDraft, 'Unsaved')
    .expectNone()
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

test('autosaves the pending edit for reload without sending after the submission save fails', async () => {
  const story = sendBeforeAutosave()

  const initialDrafts = await reloadedDrafts(story)

  story.resolve(SaveDraft, Component.noop).expectNone()

  const reloaded = Story.start(AppNoDeps, { selected: id, initialDrafts }).keepPending('workspace')

  expect(reloaded.model.drafts[id]).toMatchObject({
    message: restored,
    submission: { input: { inputId: 'pending' } },
  })

  reloaded
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('retry') }))
    .expectExact(SaveDraft)
    .fail(SaveDraft, 'Unsaved')
    .expectNone()

  expect(reloaded.subscriptions).not.toContain('draft-save')
})

test('does not keep retrying when the pending autosave also fails', () => {
  const story = sendBeforeAutosave().fail(SaveDraft, 'Unsaved').expectNone()

  expect(story.subscriptions).not.toContain('draft-save')
})

const image = (key: string) => ({
  key: ImageKey.make(key),
  file: new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType }),
})

const submitImage = () =>
  Story.start(AppNoDeps, { selected: id })
    .keepPending('workspace')
    .send(AppMessage.AddedImages({ id, images: [image('original')] }))
    .resolve(UploadImage, imageAttachment)
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('image-only') }))

test('reuses an image-only input after reload only for the same attachment and exact text', async () => {
  const original = submitImage()

  const initialDrafts = await reloadedDrafts(original)

  original.resolve(SaveDraft, Component.noop).expectExact(SendThreadInput)

  const retry = (attachmentId: AttachmentId, text: string) => {
    const story = Story.start(AppNoDeps, { selected: id, initialDrafts })
      .keepPending('workspace')
      .send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))
      .send(AppMessage.AddedImages({ id, images: [image('reselected')] }))
      .resolve(UploadImage, { ...imageAttachment, id: attachmentId })
      .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('fresh') }))
      .resolve(SaveDraft, Component.noop)
      .expectExact(SendThreadInput)

    return story.pending[0]?.command.args
  }

  const other = AttachmentId.make('b'.repeat(64))

  expect([retry(imageAttachment.id, ''), retry(other, ''), retry(imageAttachment.id, ' ')]).toEqual(
    [
      { id, inputId: 'image-only', text: '', attachmentIds: [imageAttachment.id] },
      { id, inputId: 'fresh', text: '', attachmentIds: [other] },
      { id, inputId: 'fresh', text: ' ', attachmentIds: [imageAttachment.id] },
    ],
  )
})

test('does not send an image-only input when storage can remove but cannot write', async () => {
  const story = submitImage()

  const full = Layer.effect(
    KeyValueStore.KeyValueStore,
    Effect.map(KeyValueStore.KeyValueStore, (store) => ({
      ...store,
      set: () =>
        Effect.fail(new KeyValueStore.KeyValueStoreError({ method: 'set', message: 'Full' })),
    })),
  ).pipe(Layer.provide(KeyValueStore.layerMemory))

  const failure = await pendingSave(story).pipe(
    Effect.flip,
    Effect.provide(SaveDraft.layer.pipe(Layer.provide(full))),
    Effect.runPromise,
  )

  story.fail(SaveDraft, failure).expectNone()

  expect(story.subscriptions).not.toContain('draft-save')

  expect(story.model.drafts[id]).toMatchObject({
    error: 'Unsaved',
    sending: false,
    images: [{ attachment: imageAttachment }],
  })
})

test('stores only the image chip request and clears it when the user erases the rejected draft', async () => {
  const label = imageUpload.name

  const message = {
    text: label,
    mentions: [{ start: 0, end: label.length, target: ChipTarget.Image(image('pasted')) }],
  }

  const story = Story.start(AppNoDeps, { selected: id })
    .keepPending('workspace')
    .send(AppMessage.EditedDraft({ id, message, caret: null }))
    .resolve(UploadImage, imageAttachment)
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('pasted') }))

  await Effect.gen(function* () {
    yield* pendingSave(story)

    const store = yield* KeyValueStore.KeyValueStore
    const record = yield* store.get(`harness/drafts/${id}`)

    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(record)).toEqual({
      savedAt: expect.any(Number),
      message: emptyMessage,
      submitted: {
        id,
        inputId: 'pasted',
        text: label,
        attachmentIds: [imageAttachment.id],
        mentions: [
          {
            start: 0,
            end: label.length,
            target: { _tag: 'Image', attachmentId: imageAttachment.id },
          },
        ],
      },
    })

    const initialDrafts = yield* loadSavedDrafts

    const reloaded = Story.start(AppNoDeps, { selected: id, initialDrafts }).keepPending(
      'workspace',
    )

    expect(reloaded.model.drafts[id]).toMatchObject({ message: emptyMessage, images: [] })

    reloaded
      .send(AppMessage.EditedDraft({ id, message, caret: null }))
      .resolve(UploadImage, imageAttachment)
      .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('fresh') }))
      .resolve(SaveDraft, Component.noop)
      .expectExact(SendThreadInput)

    expect(reloaded.pending[0]?.command.args).toMatchObject({ inputId: 'pasted' })

    story
      .resolve(SaveDraft, Component.noop)
      .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
      .send(AppMessage.EditedDraft({ id, message: emptyMessage, caret: null }))
      .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())

    yield* pendingSave(story)

    expect(yield* loadSavedDrafts).toEqual([])
  }).pipe(Effect.provide(draftStore), Effect.runPromise)
})

const stopped = threadDetail({
  id,
  project: '/work',
  projectName: 'work',
  title: 'Stopped',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

test('a matching echo clears only the restored form of a message sent with images', () => {
  const inputId = InputId.make('with-image')

  const submitted = {
    id,
    inputId,
    text: 'Open calibration.png@src/app.ts @Plan @Ship',
    attachmentIds: [imageAttachment.id],
    mentions: [
      { start: 5, end: 20, target: { _tag: 'Image' as const, attachmentId: imageAttachment.id } },
      { start: 20, end: 31, target: file },
      { start: 32, end: 37, target: plan },
      { start: 38, end: 43, target: ship },
    ],
  }

  const reloaded = () =>
    Story.start(AppNoDeps, {
      selected: id,
      initialDrafts: [{ thread: id, message: restored, submitted }],
    })
      .loaded('workspace', { preview: false, threads: [stopped] })
      .loaded('thread', stopped)

  const settle = (story: ReturnType<typeof reloaded>) =>
    story
      .loaded('thread', {
        ...stopped,
        timeline: [
          {
            _tag: 'Message',
            role: 'User',
            sequence: 1,
            sentAt: null,
            inputId,
            text: submitted.text,
            attachments: [imageAttachment],
          },
        ],
      })
      .subscription(`echo-${id}-${inputId}`, AppMessage.EchoedDraft({ id, inputId }))

  const original = settle(reloaded())
  const edited = { text: restored.text, mentions: [] }

  const changed = settle(
    reloaded().send(AppMessage.EditedDraft({ id, message: edited, caret: null })),
  )

  expect(savedArgs(original)).toEqual([{ thread: id, message: emptyMessage }])
  expect(original.model.drafts[id]?.message).toEqual(emptyMessage)
  expect(savedArgs(changed)).toEqual([{ thread: id, message: edited }])
})

test('does not autosave blank text over a continuation when its submission save fails', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', { preview: false, threads: [stopped] })
    .loaded('thread', { ...stopped, sequence: 4, stopSequence: 4 })
    .send(AppMessage.EditedDraft({ id, message: { text: ' ', mentions: [] }, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('continue') }))
    .fail(SaveDraft, 'Unsaved')
    .expectNone()

  expect(story.subscriptions).not.toContain('draft-save')
})

test('retries a lost continuation receipt only for the stop it continued', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', { preview: false, threads: [stopped] })
    .loaded('thread', { ...stopped, sequence: 4, stopSequence: 4 })

  const submit = (newId: string) => {
    story.send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make(newId) }))

    story.resolve(SaveDraft, Component.noop).expectExact(SendThreadInput)

    return story.pending.at(-1)?.command.args
  }

  const first = submit('first')

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  const sameStop = submit('retry')

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  story.loaded('thread', { ...stopped, sequence: 9, stopSequence: 9 })

  expect([first, sameStop, submit('later')]).toEqual([
    { id, inputId: 'first', continuation: true, text: '' },
    { id, inputId: 'first', continuation: true, text: '' },
    { id, inputId: 'later', continuation: true, text: '' },
  ])
})

test('restores a blank continuation only for its original stop after reload', async () => {
  const original = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', { preview: false, threads: [stopped] })
    .loaded('thread', { ...stopped, sequence: 4, stopSequence: 4 })
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('before-reload') }))

  const initialDrafts = await reloadedDrafts(original)

  const retry = (stopSequence: number) => {
    const story = Story.start(AppNoDeps, { selected: id, initialDrafts })
      .loaded('workspace', { preview: false, threads: [stopped] })
      .loaded('thread', { ...stopped, sequence: stopSequence, stopSequence })
      .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('after-reload') }))
      .resolve(SaveDraft, Component.noop)
      .expectExact(SendThreadInput)

    return story.pending.at(-1)?.command.args
  }

  expect([retry(4), retry(9)]).toEqual([
    { id, inputId: 'before-reload', text: '', continuation: true },
    { id, inputId: 'after-reload', text: '', continuation: true },
  ])
})

test('clears a deleted thread without dispatching its pending submission', () => {
  const story = Story.start(AppNoDeps, {
    selected: id,
    initialDrafts: [{ thread: id, message: restored }],
  }).keepPending('workspace')

  story.send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('not-sent') }))

  story.send(AppMessage.DeletedThread({ id, worktree: WorktreeOutcome.cases.None.make({}) }))

  story.resolve(SaveDraft, Component.noop)

  expect(savedArgs(story)).toEqual([{ thread: id, message: emptyMessage }])

  story
    .resolve(SaveDraft, Component.noop)
    .resolve(SaveParticipantDraft, Component.noop)
    .expectNone()

  expect(story.model.unsavedDrafts).toEqual([])
})

test('waits for the submission to be saved behind an earlier autosave before sending', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')
  const message = { text: 'Ship it', mentions: [] }

  story.send(AppMessage.EditedDraft({ id, message, caret: null }))

  story.subscription('draft-save', AppMessage.ElapsedDraftSaveDelay()).keepPending(SaveDraft)

  story.send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('first') }))

  expect(savedArgs(story)).toEqual([
    { thread: id, message },
    { thread: id, message, submitted: { id, inputId: 'first', text: 'Ship it' } },
  ])

  expect(story.pending.map(({ status }) => status)).toEqual(['running', 'queued'])

  story.resolve(SaveDraft, Component.noop).expectExact(SaveDraft)

  story.resolve(SaveDraft, Component.noop).expectExact(SendThreadInput)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  expect([story.model.drafts[id]?.message, story.model.unsavedDrafts]).toEqual([message, []])
})
