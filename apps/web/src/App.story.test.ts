import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import {
  imageAttachment,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ImageKey } from './workspace/attachment-draft.ts'
import { SendThreadInput, UploadImage } from './workspace/components/Composer.ts'
import { ChipTarget } from './workspace/message-draft.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('thread-retry')
const first = InputId.make('first-input')
const text = 'Read the saved note.'

const submit = (story: ReturnType<typeof Story.start<typeof AppNoDeps>>, newInputId: string) => {
  story.send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make(newInputId) }))

  story.resolve(SaveDraft, Component.noop).expectExact(SendThreadInput)

  return story.pending.at(-1)?.command.args
}

test('reuses the unconfirmed input ID until the sent text changes', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')

  story.send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))

  const sent = submit(story, first)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  const retried = submit(story, 'second-input')

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  story.send(
    AppMessage.EditedDraft({ id, message: { text: `  ${text} `, mentions: [] }, caret: null }),
  )

  const padded = submit(story, 'third-input')

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  story.send(
    AppMessage.EditedDraft({
      id,
      message: { text: 'A different message.', mentions: [] },
      caret: null,
    }),
  )

  const changed = submit(story, 'fourth-input')

  expect([sent, retried, padded, changed]).toEqual([
    { id, inputId: first, text },
    { id, inputId: first, text },
    { id, inputId: InputId.make('third-input'), text: `  ${text} ` },
    { id, inputId: InputId.make('fourth-input'), text: 'A different message.' },
  ])
})

test('keeps the receipt ID when an upload adds no new attachment', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')

  const file = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })

  story.send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))

  story.send(AppMessage.AddedImages({ id, images: [{ key: ImageKey.make('first'), file }] }))

  story.resolve(UploadImage, imageAttachment)

  const sent = submit(story, first)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  story.send(AppMessage.AddedImages({ id, images: [{ key: ImageKey.make('again'), file }] }))

  story.resolve(UploadImage, imageAttachment)

  const retried = submit(story, 'second-input')

  expect(sent).toEqual({ id, inputId: first, text, attachmentIds: [imageAttachment.id] })
  expect(retried).toEqual(sent)
})

const imageFile = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })

const addImage = (story: ReturnType<typeof Story.start<typeof AppNoDeps>>, key: string) =>
  story.send(AppMessage.AddedImages({ id, images: [{ key: ImageKey.make(key), file: imageFile }] }))

test('reuses the input ID when a replacement upload restores the sent attachments', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')

  story.send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))

  addImage(story, 'first').resolve(UploadImage, imageAttachment)

  const sent = submit(story, first)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  addImage(story, 'again').keepPending(UploadImage)

  story.send(AppMessage.RemovedImage({ id, key: ImageKey.make('first') }))

  story.resolve(UploadImage, imageAttachment)

  expect(submit(story, 'second-input')).toEqual(sent)
})

test('takes a fresh input ID after an image of the sent message is removed', () => {
  const second = { ...imageAttachment, id: AttachmentId.make('b'.repeat(64)) }
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')

  story.send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))

  addImage(story, 'first').resolve(UploadImage, imageAttachment)

  addImage(story, 'second').resolve(UploadImage, second)

  submit(story, first)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  addImage(story, 'third').keepPending(UploadImage)

  story.send(AppMessage.RemovedImage({ id, key: ImageKey.make('second') }))

  story.fail(UploadImage, new WorkspaceError({ reason: 'Unavailable' }))

  expect(submit(story, 'second-input')).toEqual({
    id,
    inputId: InputId.make('second-input'),
    text,
    attachmentIds: [imageAttachment.id],
  })
})

test('takes a fresh input ID when a removed image returns in the last slot', () => {
  const second = { ...imageAttachment, id: AttachmentId.make('b'.repeat(64)) }
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')

  story.send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))

  addImage(story, 'first').resolve(UploadImage, imageAttachment)

  addImage(story, 'second').resolve(UploadImage, second)

  const sent = submit(story, first)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  story.send(AppMessage.RemovedImage({ id, key: ImageKey.make('first') }))

  addImage(story, 'again').resolve(UploadImage, imageAttachment)

  expect([sent, submit(story, 'second-input')]).toEqual([
    { id, inputId: first, text, attachmentIds: [imageAttachment.id, second.id] },
    {
      id,
      inputId: InputId.make('second-input'),
      text,
      attachmentIds: [second.id, imageAttachment.id],
    },
  ])
})

test('sends a reply only after the thread model change is saved', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')

  story.send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))

  story.send(AppMessage.ChangedSettingsSave({ id, saving: true, failure: null }))

  story.send(AppMessage.SubmittedDraft({ id, newInputId: first }))

  expect(story.pending).toEqual([])

  story.send(AppMessage.ChangedSettingsSave({ id, saving: false, failure: null }))

  expect(submit(story, 'second-input')).toEqual({ id, inputId: InputId.make('second-input'), text })
})

test('expands a collapsed sidebar when the search shortcut opens search', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .keepPending('workspace')
    .send(AppMessage.ToggledRail())
    .send(AppMessage.ToggledSearch())

  const opened = { search: story.model.search, collapsed: story.model.rail.collapsed }

  story.send(AppMessage.ToggledSearch())

  expect([opened, story.model.rail.collapsed]).toEqual([{ search: '', collapsed: false }, false])
})

test('sends an image chip as a mention and retries it with the same input ID', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')
  const key = ImageKey.make('pasted')
  const label = `See ${imageUpload.name}`

  story.send(
    AppMessage.EditedDraft({
      id,
      message: {
        text: label,
        mentions: [
          { start: 4, end: label.length, target: ChipTarget.Image({ key, file: imageFile }) },
        ],
      },
      caret: null,
    }),
  )

  story.expectExact(UploadImage).resolve(UploadImage, imageAttachment)

  const sent = submit(story, first)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  const retried = submit(story, 'second-input')

  expect(sent).toEqual({
    id,
    inputId: first,
    text: label,
    attachmentIds: [imageAttachment.id],
    mentions: [
      { start: 4, end: label.length, target: { _tag: 'Image', attachmentId: imageAttachment.id } },
    ],
  })

  expect(retried).toEqual(sent)
})

test('sends a fresh input ID when a retry moves only the image mention', () => {
  const story = Story.start(AppNoDeps, { selected: id }).keepPending('workspace')
  const key = ImageKey.make('pasted')
  const name = imageUpload.name
  const label = `${name} or ${name}`
  const chip = ChipTarget.Image({ key, file: imageFile })
  const second = name.length + 4

  const chipAt = (start: number) =>
    AppMessage.EditedDraft({
      id,
      message: { text: label, mentions: [{ start, end: start + name.length, target: chip }] },
      caret: null,
    })

  story.send(chipAt(0))

  story.expectExact(UploadImage).resolve(UploadImage, imageAttachment)

  submit(story, first)

  story.fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))

  story.send(chipAt(second))

  expect(submit(story, 'second-input')).toEqual({
    id,
    inputId: InputId.make('second-input'),
    text: label,
    attachmentIds: [imageAttachment.id],
    mentions: [
      {
        start: second,
        end: second + name.length,
        target: { _tag: 'Image', attachmentId: imageAttachment.id },
      },
    ],
  })
})
