import { expect, test } from 'bun:test'

import { RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { AttachmentId } from '@harness/contracts/input-attachment'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, Workspace } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Locator } from 'effect/ui/testing'

import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { SteerThreadRun } from './app-draft-outbox.ts'
import { sent, threadScene } from './app-scene.test-utils.ts'
import { AppNoDeps, RailWidth } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { ChipEditor } from './workspace/components/ChipEditor.ts'
import type { FieldChange } from './workspace/components/ChipEditor.ts'
import { CancelThreadRun, SendThreadInput, UploadImage } from './workspace/components/Composer.ts'
import { FollowLatestTurn } from './workspace/components/Conversation.ts'
import { PreviewImage } from './workspace/components/PreviewImage.ts'
import { emptyMessage } from './workspace/message-draft.ts'
import type { MessageDraft } from './workspace/message-draft.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('thread-scene')
const runId = RunId.make('run-scene')

const thread: ThreadDetail = {
  id,
  project: '/work/harness',
  projectName: 'harness',
  title: 'Fix the composer',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
  sequence: 0,
  runStartedAt: null,
  timeline: [],
  model: 'gpt-6.2-sol',
  thinking: 'medium',
  speed: 'standard',
}

const workspace: Workspace = {
  threads: [
    {
      id,
      project: thread.project,
      projectName: thread.projectName,
      title: thread.title,
      provider: thread.provider,
      status: thread.status,
      lastActivityAt: thread.lastActivityAt,
    },
  ],
  preview: false,
}

const draft = HtmlLocator.role('textbox', { name: 'Message draft' })
const send = HtmlLocator.role('button', { name: 'Send message' })
const continueRun = HtmlLocator.role('button', { name: 'Continue run' })

const cancelledThread: ThreadDetail = {
  ...thread,
  stopSequence: 4,
  timeline: [{ _tag: 'RunStopped', sequence: 4, cause: 'Cancelled' }],
}

const scene = threadScene(workspace)

const titleStatus = Locator.and(HtmlLocator.role('status'), Locator.className('title-status'))

const glyphRows = (status: ThreadDetail['status']) => {
  const cells = scene({ ...thread, status }).all(Locator.inside(titleStatus, Locator.tag('rect')))

  const lit = new Set(
    cells
      .filter((cell) => cell.attrs?.['class']?.split(' ').includes('lit'))
      .map((cell) => `${cell.attrs?.['x']},${cell.attrs?.['y']}`),
  )

  return [0, 3, 6, 9].map((y) =>
    [0, 3, 6, 9].map((x) => (lit.has(`${x},${y}`) ? '#' : '.')).join(''),
  )
}

test('lights the dither cells that the System defines for each thread status', () => {
  expect(glyphRows('Running')).toEqual(['###.', '.#..', '#...', '...#'])
  expect(glyphRows('Waiting')).toEqual(['#.#.', '.#.#', '#.#.', '.#.#'])
  expect(glyphRows('Done')).toEqual(['####', '####', '####', '####'])
  expect(glyphRows('Failed')).toEqual(['#..#', '.##.', '.##.', '#..#'])
  expect(glyphRows('Idle')).toEqual(['....', '....', '....', '....'])
})

test('replaces the summary status in the title bar when the thread detail arrives', () => {
  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .expect(titleStatus)
    .toHaveText('Idle')
    .loaded('thread', { ...thread, status: 'Waiting' })
    .expect(titleStatus)
    .toHaveText('Waiting for you')
})

test('names the project, branch, and host of the thread in the title bar', () => {
  scene({ ...thread, branch: 'fix/composer', host: 'studio' })
    .expect(Locator.text('harness · fix/composer · studio'))
    .toHaveAttribute('title', '/work/harness')
})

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

test('focuses the reply field of a live thread and leaves a preview thread unfocused', () => {
  scene(thread).expectMount(editor(emptyMessage, false))

  threadScene({ ...workspace, preview: true })(thread).expectMount(
    ChipEditor({ value: emptyMessage, readOnly: true, acceptsImages: false }),
  )
})

test('swaps Stop for steering while drafting and returns to Stop during delivery', () => {
  const view = scene({ ...thread, status: 'Running', runId })
  const steer = HtmlLocator.role('button', { name: 'Steer run' })
  const stop = HtmlLocator.role('button', { name: 'Stop run' })

  view
    .expect(stop)
    .toBeDisabled(false)
    .expect(steer)
    .toBeAbsent()
    .mounted(ChipEditor, typed('Wait'))
    .expect(stop)
    .toBeAbsent()
    .expect(steer)
    .toBeDisabled(false)
    .mounted(ChipEditor, typed('  '))
    .expect(steer)
    .toBeAbsent()
    .expect(stop)
    .toBeDisabled(false)
    .mounted(ChipEditor, typed('Use the other branch.'))
    .click(steer)
    .expect(HtmlLocator.role('button', { name: 'Sending message' }))
    .toBeAbsent()
    .resolve(SaveDraft, Component.noop)
    .expectExact(SteerThreadRun)

  expect(view.pending[0]?.command.args).toEqual({
    id,
    runId,
    inputId: expect.any(String),
    text: 'Use the other branch.',
  })

  view.keepPending(SteerThreadRun).click(stop).expectExact(SteerThreadRun, CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })

  view.expect(HtmlLocator.role('button', { name: 'Stopping run' })).toBeDisabled()
})

test('reports a rejected steer beside the question and restores the draft after the answer', () => {
  const message = { text: 'Wait for the reviewer', mentions: [] }

  scene({ ...thread, status: 'Running', runId })
    .mounted(ChipEditor, typed(message.text))
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .keepPending(SteerThreadRun)
    .loaded('thread', {
      ...thread,
      status: 'Waiting',
      runId,
      pendingQuestion: {
        runId,
        toolCallId: ToolCallId.make('ask-before-steer'),
        questions: [{ question: 'Which branch?', field: 'ShortText', options: [] }],
      },
    })
    .fail(SteerThreadRun, new WorkspaceError({ reason: 'RunChanged' }))
    .resolve(SaveDraft, Component.noop)
    .expect(HtmlLocator.role('alert'))
    .toHaveText(/run changed.*draft was kept/iu)
    .expect(draft)
    .toBeAbsent()
    .loaded('thread', { ...thread, status: 'Running', runId })
    .expectMount(editor(message, false))
    .expectNone()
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
  const stop = HtmlLocator.role('button', { name: 'Stop run' })
  const send = HtmlLocator.role('button', { name: 'Send message' })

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
  const view = threadScene(workspace, { ...defaultPreferences, escapeStopsRun: true })(thread)
    .mounted(ChipEditor, typed('Start the run.'))
    .keydown(draft, 'Enter')
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Unavailable' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Could not confirm the send. Try again to check the same message.')
    .loaded('thread', { ...thread, status: 'Running', runId })
    .keydown(draft, 'Escape')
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

const uploaded = (name: string, hex: string) => ({
  ...imageAttachment,
  id: AttachmentId.make(hex.repeat(64)),
  name,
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

test('attaches images up to the limit of four and names each rejection', () => {
  const kept = [png('1.png'), png('2.png'), new File(['image'], '3.png'), png('4.png')]
  const extra = png('5.png')
  const note = new File(['note'], 'note.txt', { type: 'text/plain' })

  const view = imageScene().change(add, {
    files: [...kept.slice(0, 1), note, ...kept.slice(1), extra],
  })

  kept.forEach((file) => view.expectMount(PreviewImage({ file })))

  view
    .expect(HtmlLocator.role('alert'))
    .toHaveText(
      'Attach a PNG, JPEG, GIF, or WebP image. Remove an attachment before adding more images.',
    )
    .expect(HtmlLocator.role('img', { name: '5.png' }))
    .toBeAbsent()

  kept.forEach((file, index) => view.resolve(UploadImage, uploaded(file.name, `${index}`)))

  view
    .expect(add)
    .toBeDisabled()
    .click(HtmlLocator.role('button', { name: 'Remove 1.png' }))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Attach a PNG, JPEG, GIF, or WebP image.')
    .expect(add)
    .toBeDisabled(false)
    .change(add, { files: [extra] })
    .expectMount(PreviewImage({ file: extra }))
    .resolve(UploadImage, uploaded(extra.name, '9'))
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Remove an attachment before adding more images.')
    .expect(add)
    .toBeDisabled()
})

test('holds Enter and Send until the last image of the reply finishes uploading', () => {
  const first = png('first.png')
  const last = png('last.png')
  const send = HtmlLocator.role('button', { name: 'Send message' })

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
  const stop = HtmlLocator.role('button', { name: 'Stop run' })
  const send = HtmlLocator.role('button', { name: 'Send message' })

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

test('switches a running reply from Stop to steering on attachment and back on removal', () => {
  const image = png('chart.png')
  const steer = HtmlLocator.role('button', { name: 'Steer run' })
  const stop = HtmlLocator.role('button', { name: 'Stop run' })

  scene({ ...thread, status: 'Running', runId, imageInput: true })
    .expectMount(editor(emptyMessage, false, true))
    .change(add, { files: [image] })
    .expectMount(PreviewImage({ file: image }))
    .expect(steer)
    .toBeDisabled()
    .expect(stop)
    .toBeAbsent()
    .resolve(UploadImage, uploaded(image.name, 'e'))
    .expect(steer)
    .toBeDisabled(false)
    .expect(stop)
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: 'Remove chart.png' }))
    .expect(steer)
    .toBeAbsent()
    .expect(stop)
    .toBeDisabled(false)
})

test('brings Stop back for an open run after the only image of a blank reply is removed', () => {
  const image = png('chart.png')
  const send = HtmlLocator.role('button', { name: 'Send message' })

  const view = scene({ ...thread, status: 'Failed', runId, imageInput: true })
    .expectMount(editor(emptyMessage, false, true))
    .change(add, { files: [image] })
    .expectMount(PreviewImage({ file: image }))
    .expectExact(UploadImage)
    .resolve(UploadImage, uploaded(image.name, 'e'))
    .expect(send)
    .toBeDisabled(false)
    .click(HtmlLocator.role('button', { name: 'Remove chart.png' }))
    .expect(send)
    .toBeAbsent()
    .click(HtmlLocator.role('button', { name: 'Stop run' }))
    .expectExact(CancelThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({ id, runId })
})

test('leaves an image dropped anywhere over the open thread to the editor', () => {
  const title = HtmlLocator.role('heading', { name: thread.title })

  imageScene()
    .fire(title, 'dragenter')
    .expect(Locator.text('Drop images to attach'))
    .toExist()
    .drop(title, { files: [png('shot.png')] })
    .expect(Locator.text('Drop images to attach'))
    .toBeAbsent()
    .expectNone()
})

test('submits an image-only steer on Enter once the upload completes', () => {
  const image = png(imageAttachment.name)

  const view = scene({ ...thread, status: 'Running', runId, imageInput: true })
    .expectMount(editor(emptyMessage, false, true))
    .change(add, { files: [image] })
    .expectMount(PreviewImage({ file: image }))
    .expectExact(UploadImage)
    .keepPending(UploadImage)
    .keydown(draft, 'Enter')
    .expectExact(UploadImage)
    .resolve(UploadImage, imageAttachment)
    .keydown(draft, 'Enter')

  expect(view.defaultPrevented).toBe(true)

  view.resolve(SaveDraft, Component.noop).expectExact(SteerThreadRun)

  expect(view.pending.at(-1)?.command.args).toEqual({
    id,
    runId,
    inputId: expect.any(String),
    text: '',
    attachmentIds: [imageAttachment.id],
  })
})

test('leaves a file dropped inside the draft to the editor instead of the thread drop area', () => {
  imageScene()
    .fire(draft, 'dragenter')
    .expect(Locator.text('Drop images to attach'))
    .toExist()
    .drop(draft, { files: [png('inside.png')] })
    .expect(Locator.text('Drop images to attach'))
    .toBeAbsent()
    .expectNone()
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

test('shows a placeholder until the detail of the selected thread arrives', () => {
  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .expect(HtmlLocator.role('status', { name: 'Loading thread' }))
    .toExist()
})

test('reports in the timeline why a run paused', () => {
  scene({
    ...thread,
    status: 'Failed',
    runId,
    timeline: [{ _tag: 'RunStopped', sequence: 4, cause: 'Paused', reason: 'UsageLimitReached' }],
  })
    .expect(Locator.text('Run paused. The provider usage limit was reached.'))
    .toExist()
})

test('opens the conversation at its start time and follows each new user turn', () => {
  const sentAt = Date.UTC(2026, 4, 1, 14, 55)

  const timeline: ThreadDetail['timeline'] = [
    { _tag: 'Message', sequence: 2, role: 'User', text: 'Fix the rounding.', sentAt },
    { _tag: 'Message', sequence: 3, role: 'Assistant', text: 'It rounds once.', sentAt: null },
    { _tag: 'Message', sequence: 4, role: 'User', text: 'Run the tests.', sentAt: null },
    { _tag: 'Message', sequence: 5, role: 'Assistant', text: 'They pass.', sentAt: null },
  ]

  const latest = Locator.className('turn-latest')
  const start = Locator.tag('time')

  HtmlScene.start(AppNoDeps, { selected: id })
    .mounted(RailWidth)
    .loaded('workspace', workspace)
    .loaded('thread', { ...thread, timeline })
    .expectMount(FollowLatestTurn({ turn: 4 }))
    .expect(start)
    .toHaveCount(1)
    .expect(start)
    .toHaveAttribute('datetime', '2026-05-01T14:55:00.000Z')
    .expect(Locator.inside(latest, Locator.text('Run the tests.')))
    .toExist()
    .expect(Locator.inside(latest, Locator.text('They pass.')))
    .toExist()
    .expect(Locator.inside(latest, Locator.text('Fix the rounding.')))
    .toBeAbsent()
    .loaded('thread', {
      ...thread,
      timeline: [
        ...timeline,
        { _tag: 'Message', sequence: 6, role: 'User', text: 'Ship it.', sentAt: null },
      ],
    })
    .expectMount(FollowLatestTurn({ turn: 6 }))
    .expect(Locator.inside(latest, Locator.text('They pass.')))
    .toBeAbsent()
    .expect(Locator.inside(latest, Locator.text('Ship it.')))
    .toExist()
})

const holdsImages = (node: Locator.Node): boolean =>
  node.props?.['attachments'] !== undefined || (node.children ?? []).some(holdsImages)

test('shows sent images outside the bubble and keeps a bubble only for text or mentions', () => {
  const bubble = Locator.className('message-user')
  const sent = HtmlLocator.role('group', { name: 'User' })
  const blankName = { ...imageAttachment, name: ' ' }

  const view = scene({
    ...thread,
    timeline: [
      {
        _tag: 'Message',
        sequence: 2,
        role: 'User',
        text: 'Here is the reopen screen.',
        sentAt: null,
        attachments: [imageAttachment],
      },
      {
        _tag: 'Message',
        sequence: 4,
        role: 'User',
        text: ' ',
        sentAt: null,
        attachments: [imageAttachment],
      },
      {
        _tag: 'Message',
        sequence: 6,
        role: 'User',
        text: ' ',
        sentAt: null,
        attachments: [blankName],
        mentions: [{ start: 0, end: 1, target: { _tag: 'Image', attachmentId: blankName.id } }],
      },
    ],
  })
    .expect(sent)
    .toHaveCount(3)
    .expect(bubble)
    .toHaveCount(2)

  expect(view.all(sent).map(({ children = [] }) => children.map(holdsImages))).toEqual([
    [true, false],
    [true],
    [true, false],
  ])

  expect(view.all(bubble).map(holdsImages)).toEqual([false, false])

  expect(
    view
      .all(bubble)
      .map((message) =>
        message.children?.map((child) => (child.props === undefined ? child.text : child.props)),
      ),
  ).toEqual([
    ['Here is the reopen screen.'],
    [{ thread: id, attachmentId: blankName.id, label: ' ' }],
  ])
})

test('draws a chip only over each mention range and keeps typed text around them', () => {
  const bubble = Locator.className('message-user')
  const { name } = imageAttachment
  const text = `See ${name} and @${name} then ${name} too`

  const image = (start: number) => ({
    start,
    end: start + name.length,
    target: { _tag: 'Image' as const, attachmentId: imageAttachment.id },
  })

  const view = scene({
    ...thread,
    timeline: [
      {
        _tag: 'Message',
        sequence: 2,
        role: 'User',
        text,
        sentAt: null,
        attachments: [imageAttachment],
        mentions: [image(4), image(46)],
      },
    ],
  })

  const [message] = view.all(bubble)

  expect(
    message?.children?.map((child) =>
      child.props === undefined ? child.text : { chip: child.props },
    ),
  ).toEqual([
    'See ',
    { chip: { thread: id, attachmentId: imageAttachment.id, label: name } },
    ` and @${name} then `,
    { chip: { thread: id, attachmentId: imageAttachment.id, label: name } },
    ' too',
  ])
})

test('renders external URLs without requesting images from the linked hosts', () => {
  const links = Locator.inside(Locator.className('message-user'), HtmlLocator.role('link'))

  scene({
    ...thread,
    timeline: [
      {
        _tag: 'Message',
        sequence: 3,
        role: 'User',
        text: 'https://example.com/doc https://printer.local./status',
        sentAt: null,
      },
    ],
  })
    .expect(links)
    .toHaveCount(2)
    .expect(Locator.inside(links, Locator.tag('img')))
    .toHaveCount(0)
})

test('renders an assistant message as Markdown and keeps unsupported syntax as text', () => {
  const text = [
    '## Progress restored',
    '',
    'The fix is **in** `progress.ts`.',
    '',
    '::Card',
    '',
    '- [x] Restore the steps',
    '- [ ] Backfill old quotes',
    '',
    '| Quote | After |',
    '| --- | ---: |',
    '| Q-2291 | 60% |',
  ].join('\n')

  const message = Locator.className('message-assistant')

  scene({
    ...thread,
    timeline: [{ _tag: 'Message', sequence: 3, role: 'Assistant', text, sentAt: null }],
  })
    .expect(Locator.inside(message, Locator.tag('h2')))
    .toHaveText('Progress restored')
    .expect(Locator.inside(message, Locator.tag('strong')))
    .toHaveText('in')
    .expect(Locator.inside(message, Locator.text('::Card')))
    .toExist()
    .expect(HtmlLocator.role('checkbox'))
    .toHaveCount(2)
    .expect(Locator.and(Locator.tag('td'), Locator.className('align-right')))
    .toHaveText('60%')
})

test('renders each streamed draft once as Markdown and leaves one reply after it is saved', () => {
  const replies = Locator.className('message-assistant')
  const running: ThreadDetail = { ...thread, status: 'Running', runStartedAt: 0 }

  scene({ ...running, streaming: 'Rounds **once' })
    .expect(replies)
    .toHaveText('Rounds **once')
    .loaded('thread', { ...running, streaming: 'Rounds **once**, after' })
    .expect(replies)
    .toHaveText('Rounds once, after')
    .expect(Locator.inside(replies, Locator.tag('strong')))
    .toHaveText('once')
    .loaded('thread', {
      ...thread,
      timeline: [
        {
          _tag: 'Message',
          sequence: 3,
          role: 'Assistant',
          text: 'Rounds **once**, after tax.',
          sentAt: null,
        },
      ],
    })
    .expect(replies)
    .toHaveCount(1)
    .expect(replies)
    .toHaveText('Rounds once, after tax.')
    .expect(Locator.and(replies, Locator.attr('aria-busy', 'true')))
    .toBeAbsent()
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
