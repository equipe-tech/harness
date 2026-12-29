import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { sent, threadDetail, threadScene, workspaceOf } from './app-scene.test-utils.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { CancelThreadRun, SendThreadInput } from './workspace/components/Composer.ts'
import { PreviewImage } from './workspace/components/PreviewImage.ts'
import { UploadImage } from './workspace/components/UploadImage.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('thread-scene')
const runId = RunId.make('run-scene')

const thread = threadDetail({
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
})

const workspace = workspaceOf(thread)

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const send = HtmlLocator.role('button', { name: 'Send message' })
const stop = HtmlLocator.role('button', { name: 'Stop run' })
const continueRun = HtmlLocator.role('button', { name: 'Continue run' })

const cancelledThread: ThreadDetail = {
  ...thread,
  stopSequence: 4,
  timeline: [{ _tag: 'RunStopped', sequence: 4, cause: 'Cancelled' }],
}

const scene = threadScene(workspace)

const typed = (text: string): FieldChange => ({
  _tag: 'Edited',
  message: { text, mentions: [] },
  caret: null,
})

const editor = (value: MessageDraft, readOnly: boolean, acceptsImages = false) =>
  ChipEditor({ value, readOnly, acceptsImages, autofocus: true })

test('sends the draft on Enter, keeps Shift+Enter for a new line, and clears it once accepted', () => {
  const view = scene(thread)
    .mounted(ChipEditor, typed('Run the checks.'))
    .keydown(draft, 'Enter', { shift: true })

  expect(view.defaultPrevented).toBe(false)

  view.expectIgnored().keydown(draft, 'Enter')

  expect(view.defaultPrevented).toBe(true)

  view
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
    .expect(draft)
    .toHaveAttribute('aria-readonly', 'true')

  expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: 'Run the checks.' })

  view
    .resolve(SendThreadInput, sent(view).inputId)
    .expectMount(editor(emptyMessage, false))
    .expect(draft)
    .toHaveAttribute('aria-readonly', false)
})

test('keeps Enter for the input method while it composes', () => {
  const view = scene(thread)
    .mounted(ChipEditor, typed('にほん'))
    .keydown(draft, 'Enter', { composing: true })

  expect(view.defaultPrevented).toBe(false)

  view.expectIgnored()
})

test('offers Stop while the thread runs until the draft has text, then sends it', () => {
  const view = scene({ ...thread, status: 'Running', runId })

  view
    .expectMount(editor(emptyMessage, false))
    .expect(send)
    .toBeAbsent()
    .click(stop)
    .expectExact(CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })

  view.expect(HtmlLocator.role('button', { name: 'Stopping run' })).toBeDisabled()

  scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, typed('Keep the old rounding.'))
    .expect(stop)
    .toBeAbsent()
    .expect(send)
    .toBeDisabled(false)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
})

test('keeps Stop beside the retry of a message that the running thread did not confirm', () => {
  scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, typed('Keep the old rounding.'))
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('button', { name: 'Retry pending message' }))
    .toExist()
    .expect(send)
    .toBeAbsent()
    .click(stop)
    .expectExact(CancelThreadRun)
})

test('replaces the running composer with the pending question', () => {
  const view = scene({
    ...thread,
    status: 'Waiting',
    runId,
    pendingQuestion: {
      runId,
      toolCallId: ToolCallId.make('ask-scene'),
      questions: [{ question: 'Which branch?', field: 'ShortText', options: [] }],
    },
  })

  view
    .expect(draft)
    .toBeAbsent()
    .expect(HtmlLocator.role('region', { name: 'Question' }))
    .toHaveCount(1)
    .expect(HtmlLocator.role('button', { name: 'Stop run' }))
    .toBeAbsent()
})

test('offers Stop for an open failed run until the draft has text, then Send', () => {
  scene({ ...thread, status: 'Failed', runId })
    .expect(stop)
    .toBeDisabled(false)
    .expect(send)
    .toBeAbsent()
    .mounted(ChipEditor, typed('Try again.'))
    .expect(send)
    .toBeDisabled(false)
    .expect(stop)
    .toBeAbsent()
    .mounted(ChipEditor, typed('  '))
    .expect(stop)
    .toExist()
})

test('continues a cancelled run from an empty draft and offers Send once the draft has text', () => {
  const view = scene(cancelledThread)

  view
    .expect(send)
    .toBeAbsent()
    .mounted(ChipEditor, typed('Try again.'))
    .expect(continueRun)
    .toBeAbsent()
    .mounted(ChipEditor, typed('  '))
    .click(continueRun)
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: '', continuation: true })
})

test('offers Continue again only after the thread shows a new stop', () => {
  const view = scene(cancelledThread)
    .expectMount(editor(emptyMessage, false))
    .click(continueRun)
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  view
    .resolve(SendThreadInput, sent(view).inputId)
    .expectExact(SaveDraft)
    .resolve(SaveDraft, Component.noop)
    .expect(continueRun)
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('thread', { ...cancelledThread, stopSequence: 9 })
    .expect(continueRun)
    .toBeDisabled(false)
})

test('shows an interrupted run in the timeline and retries it there from an empty draft', () => {
  const retry = HtmlLocator.role('button', { name: 'Retry' })
  const image = png('chart.png')

  const view = scene({
    ...thread,
    status: 'Failed',
    stopSequence: 2,
    imageInput: true,
    timeline: [{ _tag: 'Message', sequence: 1, role: 'User', text: 'Fix it.', sentAt: null }],
  })

  view
    .expect(Locator.className('run-stop'))
    .toHaveText('The run stopped before it finished.Retry')
    .mounted(ChipEditor, typed('Try again.'))
    .expect(retry)
    .toBeAbsent()
    .mounted(ChipEditor, typed(''))
    .change(add, { files: [image] })
    .expectMount(PreviewImage({ file: image }))
    .expect(retry)
    .toBeAbsent()
    .resolve(UploadImage, uploaded('chart.png', 'e'))
    .expect(retry)
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: 'Remove chart.png' }))
    .click(retry)
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: '', continuation: true })
})

test('offers only Continue for a paused run and holds it until /stop succeeds', () => {
  const view = scene({
    ...thread,
    status: 'Failed',
    runId,
    stopSequence: 6,
    failure: { reason: 'UsageLimitReached', message: 'Limit reached.' },
  })
    .expectMount(editor(emptyMessage, false))
    .expect(HtmlLocator.role('button', { name: 'Stop run' }))
    .toBeAbsent()
    .expect(continueRun)
    .toBeDisabled(false)
    .mounted(ChipEditor, {
      _tag: 'Edited',
      message: { text: '/', mentions: [] },
      caret: { start: 1, end: 1 },
    })
    .loaded('skills', [])
    .click(Locator.inside(HtmlLocator.role('option'), Locator.text('/stop', { exact: true })))
    .expectExact(CancelThreadRun)
    .keepPending(CancelThreadRun)
    .expect(continueRun)
    .toBeDisabled()
    .keydown(draft, 'Enter')

  expect(view.pending.map(({ command }) => command.args)).toEqual([{ id, runId }])

  view
    .resolve(CancelThreadRun, Component.noop)
    .expect(continueRun)
    .toBeDisabled()
    .keydown(draft, 'Enter')
    .expectNone()
    .loaded('thread', { ...cancelledThread, stopSequence: 7 })
    .expect(continueRun)
    .toBeDisabled(false)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
})

test('leaves continuation of a usage limit pause to the band and keeps the reply composer', () => {
  scene({
    ...thread,
    status: 'Failed',
    runId,
    stopSequence: 6,
    failure: { reason: 'UsageLimitReached', message: 'Limit reached.' },
    quotaResume: { account: 'work', runId, stopSequence: 6 },
  })
    .expectMount(editor(emptyMessage, false))
    .expect(continueRun)
    .toBeAbsent()
    .expect(HtmlLocator.role('button', { name: 'Stop run' }))
    .toBeAbsent()
    .expect(send)
    .toBeDisabled(true)
})

test('shows the latest Stop failure only while its run is open', () => {
  const view = scene(thread)
    .mounted(ChipEditor, typed('Start the run.'))
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not confirm the send. Try again to check the same message.')
    .loaded('thread', { ...thread, status: 'Running', runId })
    .mounted(ChipEditor, typed(''))
    .click(HtmlLocator.role('button', { name: 'Stop run' }))
    .expectExact(CancelThreadRun)
    .fail(CancelThreadRun, new WorkspaceError({ reason: 'Busy' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Another process is changing this run. Try again in a moment.')
    .loaded('thread', thread)

  view.expect(HtmlLocator.role('alert')).toHaveCount(0)
})

const png = (name: string) => new File(['image'], name, { type: 'image/png' })

const add = HtmlLocator.label('Add attachment')

const imageScene = () =>
  scene({ ...thread, imageInput: true }).expectMount(editor(emptyMessage, false, true))

const uploaded = (name: string, hex: string) => ({
  ...imageAttachment,
  id: AttachmentId.make(hex.repeat(64)),
  name,
})

test('tells the user to select the images again when their upload fails', () => {
  const image = png('image.png')

  imageScene()
    .change(add, { files: [image] })
    .expectMount(PreviewImage({ file: image }))
    .expectExact(UploadImage)
    .fail(UploadImage, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not upload the images. Select them again to retry.')
    .expect(HtmlLocator.role('img', { name: 'image.png' }))
    .toBeAbsent()
})

test('hides Continue while the only image of a blank draft uploads', () => {
  const image = png('chart.png')

  scene({ ...cancelledThread, imageInput: true })
    .expectMount(editor(emptyMessage, false, true))
    .expect(continueRun)
    .toBeDisabled(false)
    .change(add, { files: [image] })
    .expectMount(PreviewImage({ file: image }))
    .expectExact(UploadImage)
    .expect(continueRun)
    .toBeAbsent()
    .resolve(UploadImage, uploaded(image.name, 'e'))
    .expect(continueRun)
    .toBeAbsent()
    .expect(send)
    .toBeDisabled(false)
})

test('holds Enter and Send until the last image of the reply finishes uploading', () => {
  const first = png('first.png')
  const last = png('last.png')

  const view = imageScene()
    .mounted(ChipEditor, typed('Compare these.'))
    .change(add, { files: [first, last] })
    .expectMount(PreviewImage({ file: first }))
    .expectMount(PreviewImage({ file: last }))
    .expectExact(UploadImage, UploadImage)
    .keepPending(UploadImage)
    .resolve(UploadImage, uploaded(first.name, 'a'))
    .keydown(draft, 'Enter')
    .expectExact(UploadImage)
    .expect(send)
    .toBeDisabled()
    .resolve(UploadImage, uploaded(last.name, 'b'))
    .expect(send)
    .toBeDisabled(false)
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toMatchObject({
    text: 'Compare these.',
    attachmentIds: [uploaded(first.name, 'a').id, uploaded(last.name, 'b').id],
  })
})

test('keeps Stop for an open run until an image without text uploads, then sends it on Enter', () => {
  const image = png('chart.png')

  const view = scene({ ...thread, status: 'Failed', runId, imageInput: true })
    .expectMount(editor(emptyMessage, false, true))
    .expect(send)
    .toBeAbsent()
    .change(add, { files: [image] })
    .expectMount(PreviewImage({ file: image }))
    .expectExact(UploadImage)
    .expect(stop)
    .toBeDisabled(false)
    .expect(send)
    .toBeAbsent()
    .resolve(UploadImage, uploaded(image.name, 'd'))
    .expect(send)
    .toBeDisabled(false)
    .expect(stop)
    .toBeAbsent()
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(view.pending.at(-1)?.command.args).toEqual({
    id,
    inputId: expect.any(String),
    text: '',
    attachmentIds: [uploaded(image.name, 'd').id],
  })
})

test('offers no image picker, paste, or drop on a worker thread opened directly', () => {
  const title = HtmlLocator.role('heading', { name: thread.title })
  const worker = { ...thread, imageInput: true, coordinator: ThreadId.make('coordinator') }

  const view = scene(worker)
    .expectMount(editor(emptyMessage, false, false))
    .expect(HtmlLocator.label('Add attachment'))
    .toBeDisabled()

  expect(() => view.drop(title, { files: [png('dropped.png')] })).toThrow('accepts "Files"')
})

for (const limited of [false, true]) {
  test(`continues only the latest cancellation after a ${limited ? 'usage limit' : 'stream'} pause`, () => {
    const pause = {
      _tag: 'RunStopped',
      sequence: 2,
      cause: 'Paused',
      reason: limited ? 'UsageLimitReached' : 'StreamFailed',
      at: 1000,
    } as const

    const cancellation = { _tag: 'RunStopped', sequence: 3, cause: 'Cancelled' } as const

    const view = scene({
      ...thread,
      status: 'Failed',
      runId,
      stopSequence: 2,
      timeline: [pause],
      ...(limited && { quotaResume: { account: 'work', runId, stopSequence: 2 } }),
    }).loaded('thread', {
      ...thread,
      stopSequence: 3,
      timeline: limited ? [pause] : [pause, cancellation],
    })

    const row = Locator.className('run-stop')

    view
      .expectMount(editor(emptyMessage, false))
      .expect(Locator.inside(row, Locator.tag('button')))
      .toHaveCount(1)
      .expect(Locator.inside(row, Locator.text('Run cancelled.')))
      .toExist()
      .click(
        Locator.inside(
          Locator.attr('data-cause', 'Cancelled'),
          HtmlLocator.role('button', { name: 'Continue' }),
        ),
      )
      .resolve(SaveDraft, Component.noop)
      .expectExact(SendThreadInput)

    expect(view.pending.at(-1)?.command.args).toMatchObject({ id, text: '', continuation: true })
  })
}
