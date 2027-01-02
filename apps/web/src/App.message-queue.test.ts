import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import type { TimelineEntry } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { blankEditor, threadDetail, threadScene, threadSummary } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { defaultPreferences } from './settings/preferences.ts'
import { ImageKey } from './workspace/attachment-draft.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { ChangeQueue, LoadQueuedImages } from './workspace/queue-commands.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('busy')
const first = InputId.make('first')
const second = InputId.make('second')
const newInputId = InputId.make('new')

const queued = (
  item: InputId,
  sequence: number,
  fields: Partial<Extract<TimelineEntry, { _tag: 'Message' }>> = {},
): TimelineEntry => ({
  _tag: 'Message',
  role: 'User',
  sequence,
  inputId: item,
  text: item,
  sentAt: 0,
  queued: true,
  queue: { item, version: item, position: sequence },
  ...fields,
})

const row = threadSummary({ id, status: 'Running' })

const thread = (...timeline: ReadonlyArray<TimelineEntry>) => ({
  ...threadDetail(row),
  runId: RunId.make('run'),
  queueHeld: false,
  imageInput: true,
  timeline,
})

const both = thread(queued(first, 1), queued(second, 2))

const start = (followUp: 'Interrupt' | 'Queue' = 'Interrupt', detail = both) =>
  Story.start(AppNoDeps, {
    selected: id,
    initialPreferences: { ...defaultPreferences, followUp },
  })
    .loaded('workspace', { threads: [row], preview: false })
    .loaded('thread', detail)

const typed = (text: string) =>
  AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null })

const submit = (alternate = false) =>
  AppMessage.SubmittedDraft({ id, newInputId, ...(alternate && { alternate }) })

const edit = (item: InputId) => AppMessage.RequestedQueueEdit({ id, item })

const opened = (story: ReturnType<typeof start>, item = first) =>
  story.send(edit(item)).resolve(FocusComposer, Component.noop)

const text = (story: ReturnType<typeof start>) => story.model.drafts[id]?.message.text

test.each([
  ['Interrupt', false, undefined],
  ['Interrupt', true, 'FollowUp'],
  ['Queue', false, 'FollowUp'],
  ['Queue', true, undefined],
] as const)(
  'with %s as the default and alternate %p, sends delivery %p',
  (mode, alternate, sent) => {
    const story = start(mode).send(typed('next')).send(submit(alternate))

    const { pending } = story.resolve(SaveDraft, Component.noop).expectExact(SendThreadInput)

    expect(pending[0]?.command.args).toEqual({
      id,
      inputId: newInputId,
      text: 'next',
      steers: true,
      ...(sent && { delivery: sent }),
    })
  },
)

test('cancelling an edit restores the draft that was in the composer', () => {
  const story = opened(start().send(typed('my draft')))

  expect(text(story)).toBe('first')

  story.send(typed('changed')).send(AppMessage.CancelledQueueEdit({ id }))

  expect(text(story)).toBe('my draft')
  expect(story.model.queues.edits).toEqual({})
})

test('another message cannot be opened over an edit', () => {
  const story = opened(start()).send(typed('changed')).send(edit(second))

  expect(text(story)).toBe('changed')
  expect(story.model.queues.edits[id]?.item).toBe(first)
})

test.each([
  ['', 'changed', 'Your edit is in the composer.'],
  ['my draft', 'my draft', 'Your edit was discarded.'],
])(
  'with %p in the composer, a changed edit whose message left ends as %p',
  (draft, kept, notice) => {
    const story = opened(start().send(typed(draft)))
      .send(typed('changed'))
      .loaded('thread', thread(queued(second, 2)))
      .subscription(`left-queue-${id}-${first}`, AppMessage.LeftQueue({ id, item: first }))

    expect(text(story)).toBe(kept)
    expect(story.model.queues.edits).toEqual({})
    expect(story.model.queues.notices[id]?.text).toContain(notice)
  },
)

test('a save decides the edit even when the message leaves the queue meanwhile', () => {
  const story = opened(start()).send(typed('changed')).send(submit())

  expect(story.pending.at(-1)?.command.args).toEqual({
    id,
    item: first,
    inputId: newInputId,
    change: { _tag: 'Edit', version: first, text: 'changed' },
  })

  story.loaded('thread', thread(queued(second, 2)))

  expect(story.subscriptions).not.toContain(`left-queue-${id}-${first}`)

  story.resolve(ChangeQueue, 'Gone')

  expect(text(story)).toBe('changed')
  expect(story.model.queues.edits).toEqual({})
})

test('losing to another window keeps the edit open and saves over the version then shown', () => {
  const other = InputId.make('other')

  const story = opened(start()).send(typed('mine')).send(submit()).resolve(ChangeQueue, 'Edited')

  expect(text(story)).toBe('mine')

  const theirs = queued(first, 3, {
    inputId: other,
    text: 'theirs',
    queue: { item: first, version: other, position: 1 },
  })

  story
    .loaded('thread', thread(theirs))
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('again') }))

  expect(story.pending.at(-1)?.command.args).toMatchObject({
    inputId: 'again',
    change: { version: other, text: 'mine' },
  })
})

test('an edit keeps the image and the mention of the queued message', () => {
  const key = ImageKey.make('image')
  const mentions = [{ start: 5, end: 12, target: { _tag: 'File', path: 'app.ts' } as const }]

  const detail = thread(
    queued(first, 1, { text: 'Open @app.ts', mentions, attachments: [imageAttachment] }),
  )

  const story = start('Interrupt', detail)
    .send(edit(first))
    .resolve(LoadQueuedImages, [
      { key, file: new File(['x'], imageAttachment.name), attachment: imageAttachment },
    ])
    .resolve(FocusComposer, Component.noop)
    .send(submit())

  expect(story.pending.at(-1)?.command.args).toMatchObject({
    change: { text: 'Open @app.ts', mentions, attachmentIds: [imageAttachment.id] },
  })
})

test.each([true, false])('an idle thread offers Send now with queueHeld %p', (queueHeld) => {
  const idle = threadSummary({ id, status: 'Idle' })

  threadScene({ threads: [idle], preview: false })({
    ...threadDetail(idle),
    queueHeld,
    timeline: [queued(first, 1)],
  })
    .expectMount(blankEditor)
    .click(HtmlLocator.role('button', { name: 'Send now' }))
    .expectExact(ChangeQueue)
})
