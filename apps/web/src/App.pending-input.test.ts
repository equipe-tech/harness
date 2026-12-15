import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { ThreadDetail, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator, Story } from 'effect/ui/testing'

import {
  imageAttachment,
  imageUpload,
} from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { sent, threadDetail, threadScene } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { SendThreadInput, UploadImage } from './workspace/components/Composer.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { InsetTimeline } from './workspace/components/InsetTimeline.ts'
import { PreviewImage } from './workspace/components/PreviewImage.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('first-thread')

const first: ThreadSummary = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Round invoices',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const other = { ...first, id: ThreadId.make('other-thread'), title: 'Review taxes' }
const scene = threadScene({ threads: [first, other], preview: false })
const thread = threadDetail(first)
const text = 'Check the total.'
const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const send = HtmlLocator.role('button', { name: 'Send message' })
const pending = HtmlLocator.role('status', { name: 'Pending user message' })

const emptyEditor = (acceptsImages: boolean) =>
  ChipEditor({ value: { text: '', mentions: [] }, readOnly: false, acceptsImages, autofocus: true })

const typed = (value: string): FieldChange => ({
  _tag: 'Edited',
  message: { text: value, mentions: [] },
  caret: null,
})

const echoed = (inputId: InputId): ThreadDetail => ({
  ...thread,
  timeline: [
    { _tag: 'Message', role: 'User', sequence: 2, sentAt: null, inputId, text },
    { _tag: 'Message', role: 'Assistant', sequence: 3, sentAt: null, text: 'Done.' },
  ],
})

const submit = () =>
  scene(thread)
    .mounted(ChipEditor, typed(text))
    .keydown(draft, 'Enter')
    .expectExact(SaveDraft)
    .expect(pending)
    .toHaveText(text)
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

test('keeps the acknowledged message until its own echo and protects a newer draft', () => {
  const view = submit()
  const { inputId } = sent(view)

  view
    .expect(pending)
    .toHaveText(text)
    .resolve(SendThreadInput, inputId)
    .resolve(SaveDraft, Component.noop)
    .expectMount(emptyEditor(false))
    .loaded('thread', echoed(InputId.make('other-input')))
    .expect(pending)
    .toHaveText(text)
    .mounted(ChipEditor, typed('Check the discount.'))
    .expect(send)
    .toBeDisabled()
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('thread', echoed(inputId))
    .expect(pending)
    .toBeAbsent()
    .subscription(`echo-${id}-${inputId}`, AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .loaded('thread', thread)
    .expect(pending)
    .toBeAbsent()
    .expect(send)
    .toBeDisabled(false)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(sent(view).text).toBe('Check the discount.')
})

test('replaces pending on an early echo and does not resurrect it on acknowledgement', () => {
  const view = submit()
  const { inputId } = sent(view)

  view
    .loaded('thread', echoed(inputId))
    .expect(pending)
    .toBeAbsent()
    .expect(Locator.text(text, { exact: true }))
    .toHaveCount(1)
    .resolve(SendThreadInput, inputId)
    .resolve(SaveDraft, Component.noop)
    .expect(pending)
    .toBeAbsent()
    .mounted(ChipEditor, typed(text))
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
    .expect(pending)
    .toHaveText(text)

  expect(sent(view).inputId).not.toBe(inputId)
})

test('settles a normal send accepted as an answer when a question races submission', () => {
  const view = submit()
  const { inputId } = sent(view)

  const answer = {
    _tag: 'Answer',
    questions: ['What should I check?'],
    reply: { _tag: 'Text', text },
  }

  const earlier = [
    { ...answer, sequence: 1 },
    { ...answer, sequence: 2, inputId: 'another-receipt' },
  ]

  const decode = Schema.decodeUnknownSync(ThreadDetail)

  view
    .resolve(SendThreadInput, inputId)
    .resolve(SaveDraft, Component.noop)
    .mounted(ChipEditor, typed('Check the discount.'))
    .loaded('thread', decode({ ...thread, timeline: earlier }))
    .expect(pending)
    .toHaveText('Check the total.')
    .expect(send)
    .toBeDisabled()
    .loaded(
      'thread',
      decode({ ...thread, timeline: [...earlier, { ...answer, sequence: 3, inputId }] }),
    )
    .expect(pending)
    .toBeAbsent()
    .subscription(`echo-${id}-${inputId}`, AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .expect(send)
    .toBeDisabled(false)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(sent(view).text).toBe('Check the discount.')
})

test('keeps an unavailable send pending and retries only the original request', () => {
  const view = submit()
  const original = sent(view)

  view
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(pending)
    .toHaveText(text)
    .keydown(draft, 'Enter')
    .expectNone()
    .click(HtmlLocator.role('button', { name: 'Retry pending message' }))
    .expectExact(SendThreadInput)
    .expect(pending)
    .toHaveText(text)

  expect(sent(view)).toEqual(original)
})

test('a durable echo settles a lost acknowledgement without erasing later edits', () => {
  const view = submit()
  const { inputId } = sent(view)

  view
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .mounted(ChipEditor, typed('Check the dates.'))
    .loaded('thread', echoed(inputId))
    .subscription(`echo-${id}-${inputId}`, AppMessage.EchoedDraft({ id, inputId }))
    .expectExact(SaveDraft)

  expect(view.pending.at(-1)?.command.args).toEqual({
    thread: id,
    message: { text: 'Check the dates.', mentions: [] },
  })

  view
    .resolve(SaveDraft, Component.noop)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(sent(view).text).toBe('Check the dates.')
})

test('an echo before a transport failure supersedes the unconfirmed send', () => {
  const view = submit()
  const { inputId } = sent(view)

  view
    .loaded('thread', echoed(inputId))
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .subscription(`echo-${id}-${inputId}`, AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
    .expect(send)
    .toBeDisabled()
    .keydown(draft, 'Enter')
    .expectNone()
})

test('an early echo unlocks the composer and a late transport failure cannot undo it', () => {
  const view = submit()
  const { inputId } = sent(view)

  view
    .keepPending(SendThreadInput)
    .loaded('thread', echoed(inputId))
    .subscription(`echo-${id}-${inputId}`, AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .expectMount(emptyEditor(false))
    .mounted(ChipEditor, typed('The next draft'))
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
    .expect(send)
    .toBeDisabled(false)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(sent(view).text).toBe('The next draft')
})

test('acknowledgement off screen belongs only to the originating thread', () => {
  const view = submit()
  const { inputId } = sent(view)

  view
    .keepPending(SendThreadInput)
    .click(HtmlLocator.role('button', { name: other.title }))
    .resolve(RememberThread, undefined)
    .loaded('thread', { ...echoed(inputId), ...other })
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .mounted(ChipEditor, typed('Sales tax.'))
    .resolve(SendThreadInput, inputId)
    .resolve(SaveDraft, Component.noop)
    .expect(pending)
    .toBeAbsent()
    .expect(send)
    .toBeDisabled(false)
    .click(HtmlLocator.role('button', { name: first.title }))
    .resolve(RememberThread, undefined)
    .loaded('thread', thread)
    .mounted(FollowLatestTurn)
    .mounted(InsetTimeline)
    .expect(pending)
    .toHaveText(text)
    .loaded('thread', echoed(inputId))
    .expect(pending)
    .toBeAbsent()
})

test('ignores a submit from a composer that navigation replaced', () => {
  const story = Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', { threads: [first, other], preview: false })
    .loaded('thread', thread)
    .send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))
    .send(AppMessage.RestoredThreadFromHistory({ id: other.id }))
    .loaded('thread', threadDetail(other))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('stale') }))
    .expectNone()

  expect(story.model.drafts[id]?.message.text).toBe('Check the total.')
})

test('a continuation waits for no user message and leaves the next draft sendable', () => {
  const view = scene({ ...thread, stopSequence: 4 })
    .expectMount(emptyEditor(false))
    .click(HtmlLocator.role('button', { name: 'Continue run' }))
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
    .expect(pending)
    .toBeAbsent()

  view
    .resolve(SendThreadInput, sent(view).inputId)
    .resolve(SaveDraft, Component.noop)
    .expect(pending)
    .toBeAbsent()
    .mounted(ChipEditor, typed(text))
    .expect(send)
    .toBeDisabled(false)
})

test('keeps an attachment-only send identifiable without an empty bubble', () => {
  const file = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })

  const view = scene({ ...thread, imageInput: true })
    .expectMount(emptyEditor(true))
    .change(HtmlLocator.label('Add attachment'), { files: [file] })
    .expectMount(PreviewImage({ file }))
    .resolve(UploadImage, imageAttachment)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  const { inputId } = sent(view)

  view
    .resolve(SendThreadInput, inputId)
    .expect(pending)
    .toHaveText('calibration.png')
    .resolve(SaveDraft, Component.noop)
    .subscription(`delayed-echo-${id}-${inputId}`, AppMessage.DelayedDraftEcho({ id, inputId }))
    .click(HtmlLocator.role('button', { name: 'Retry pending message' }))
    .expectExact(SendThreadInput)

  expect(sent(view)).toEqual({ id, inputId, text: '', attachmentIds: [imageAttachment.id] })

  view
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('button', { name: 'Retry pending message' }))
    .toBeDisabled(false)
    .expect(pending)
    .toHaveText('calibration.png')
    .loaded('thread', {
      ...thread,
      timeline: [
        {
          _tag: 'Message',
          role: 'User',
          text: '',
          sequence: 2,
          sentAt: null,
          inputId,
          attachments: [imageAttachment],
        },
      ],
    })
    .expect(pending)
    .toBeAbsent()
    .subscription(`echo-${id}-${inputId}`, AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
})

const cancelOffline = () =>
  scene(thread)
    .loaded('workspace', { threads: [first], preview: false, reconnecting: true })
    .mounted(ChipEditor, typed(text))
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectNone()
    .expect(pending)
    .toHaveText(text)
    .click(HtmlLocator.role('button', { name: 'Cancel pending retry' }))
    .expect(pending)
    .toBeAbsent()
    .expectExact(SaveDraft)

test('cancelling an offline retry keeps the editor and disarms reconnect', () => {
  const view = cancelOffline()

  expect(view.pending[0]?.command.args).toMatchObject({ message: { text, mentions: [] } })

  view
    .resolve(SaveDraft, Component.noop)
    .loaded('workspace', { threads: [first], preview: false })
    .expectNone()
    .expect(send)
    .toBeDisabled(false)
})

test('a failed cancellation stays disarmed and retries only storage with the latest edit', () => {
  const retrySave = HtmlLocator.role('button', { name: 'Retry saving cancellation' })

  const view = cancelOffline()
    .keepPending(SaveDraft)
    .loaded('workspace', { threads: [first], preview: false, reconnectGeneration: 1 })
    .loaded('thread', { ...thread, reconnectGeneration: 1 })
    .fail(SaveDraft, 'Unsaved')
    .expectNone()
    .expect(HtmlLocator.role('alert'))
    .toExist()
    .expect(pending)
    .toBeAbsent()
    .expect(HtmlLocator.role('button', { name: 'Retry pending message' }))
    .toBeAbsent()
    .mounted(ChipEditor, typed('Keep this edit.'))
    .click(retrySave)
    .expectExact(SaveDraft)
    .expect(retrySave)
    .toBeAbsent()

  expect(view.pending[0]?.command.args).toMatchObject({
    message: { text: 'Keep this edit.', mentions: [] },
  })

  expect(view.pending[0]?.command.args).not.toHaveProperty('pending')

  view
    .resolve(SaveDraft, Component.noop)
    .expectNone()
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
    .expect(send)
    .toBeDisabled(false)
})

test('a late cancellation failure cannot mark a new send of the same input as cancelled', () => {
  cancelOffline()
    .keepPending(SaveDraft)
    .keydown(draft, 'Enter')
    .fail(SaveDraft, 'Unsaved')
    .resolve(SaveDraft, Component.noop)
    .expect(pending)
    .toHaveText(text)
    .expect(HtmlLocator.role('button', { name: 'Retry saving cancellation' }))
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: 'Retry pending message' }))
    .expectExact(SendThreadInput)
})

test('removing a pending attachment cancels its retry and sends the edited text with a new ID', () => {
  const file = new File([imageUpload.bytes], imageUpload.name, { type: imageUpload.mediaType })

  const view = scene({ ...thread, imageInput: true })
    .mounted(ChipEditor, typed(text))
    .change(HtmlLocator.label('Add attachment'), { files: [file] })
    .expectMount(PreviewImage({ file }))
    .resolve(UploadImage, imageAttachment)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  const original = sent(view)

  view
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .click(HtmlLocator.role('button', { name: 'Remove calibration.png' }))
    .expect(pending)
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(sent(view)).toEqual({ id, text, inputId: expect.any(String) })
  expect(sent(view).inputId).not.toBe(original.inputId)
})
