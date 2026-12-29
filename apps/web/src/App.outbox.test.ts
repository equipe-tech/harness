import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { CancelThreadRun, SendThreadInput } from './workspace/components/Composer.ts'
import { ChipTarget } from './workspace/message-draft.ts'
import { loadSavedDrafts, SaveDraft, SavedDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('offline')
const inputId = InputId.make('original')
const other = ThreadId.make('other')

const row: ThreadSummary = {
  id,
  project: '/project',
  projectName: 'project',
  title: 'Review',
  provider: 'Codex',
  status: 'Idle',
  lastActivityAt: null,
}

const detail = threadDetail(row)
const workspace = { threads: [row, { ...row, id: other }], preview: false }
const resumed = { ...workspace, reconnectGeneration: 1 }
const offline = { ...resumed, reconnecting: true as const }
const fresh = { ...detail, reconnectGeneration: 1 }
const text = 'Open @app.ts'
const mentions = [{ start: 5, end: 12, target: ChipTarget.File({ path: 'app.ts' }) }]
const message = { text, mentions }
const edit = AppMessage.EditedDraft({ id, message, caret: null })
const submit = AppMessage.SubmittedDraft({ id, newInputId: inputId })
const reconnected = AppMessage.ReconnectedDraft({ id, inputId })
const retry = AppMessage.RetryQueuedDraft({ id, inputId })
const recovered = 'reconnected-offline-original'
const unavailable = new WorkspaceError({ reason: 'Unavailable' })

const start = () =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', detail)
    .send(edit)

const paused = () =>
  start()
    .loaded('workspace', offline)
    .send(submit)
    .expectExact(SaveDraft)
    .resolve(SaveDraft, Component.noop)
    .expectNone()

test('desktop close confirms an online save without waiting for delivery', () => {
  start()
    .send(submit)
    .keepPending(SaveDraft)
    .send(AppMessage.RequestedDraftFlush())
    .resolve(SaveDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
    .expectExact(SendThreadInput)
})

test('desktop close waits for an in-flight outbox write without requeuing or sending it', () => {
  const story = start()
    .loaded('workspace', offline)
    .send(submit)
    .keepPending(SaveDraft)
    .send(AppMessage.RequestedDraftFlush())
    .expectExact(SaveDraft)

  story
    .resolve(SaveDraft, Component.noop)
    .emitted({ _tag: 'FlushedDrafts', saved: true })
    .expectNone()
})

test('saves the exact offline input before delivery and spends only one reconnect attempt', () => {
  const story = start().loaded('workspace', offline).send(submit).expectExact(SaveDraft)

  expect(story.pending[0]?.command.args).toEqual({
    thread: 'offline',
    message,
    submitted: { id: 'offline', inputId: 'original', text, mentions },
    pending: true,
  })

  story
    .resolve(SaveDraft, Component.noop)
    .send(submit)
    .expectNone()
    .loaded('workspace', resumed)
    .send(reconnected)
    .expectNone()

  expect(story.subscriptions).not.toContain(recovered)

  story
    .loaded('thread', fresh)
    .subscription(recovered, reconnected)
    .keepPending(SendThreadInput)
    .send(reconnected)
    .send(retry)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({
    id: 'offline',
    inputId: 'original',
    text,
    mentions,
  })

  story
    .fail(SendThreadInput, unavailable)
    .loaded('workspace', offline)
    .loaded('workspace', resumed)
    .loaded('thread', fresh)
    .send(reconnected)
    .expectNone()

  expect(story.subscriptions).not.toContain(recovered)

  story.send(retry).expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId, text, mentions })
})

test('waits for a disconnect before retrying a lost receipt and still waits for its echo', () => {
  const story = start()
    .send(submit)
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, unavailable)
    .loaded('workspace', workspace)
    .send(reconnected)
    .expectNone()
    .loaded('workspace', offline)
    .subscription('disconnected-offline-original', AppMessage.DisconnectedDraft({ id, inputId }))
    .loaded('thread', fresh)
    .loaded('workspace', resumed)
    .subscription(recovered, reconnected)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId, text, mentions })

  story
    .resolve(SendThreadInput, inputId)
    .resolve(SaveDraft, Component.noop)
    .send(reconnected)
    .expectNone()

  expect(story.model.drafts[id]?.awaitingEcho?.inputId).toBe(inputId)
})

test('an echo crossing reconnect wins even before its settlement update', () => {
  const story = paused()
    .loaded('workspace', resumed)
    .loaded('thread', {
      ...fresh,
      timeline: [{ _tag: 'Message', role: 'User', sequence: 1, sentAt: null, inputId, text }],
    })
    .send(reconnected)
    .send(retry)
    .expectNone()
    .subscription('echo-offline-original', AppMessage.EchoedDraft({ id, inputId }))
    .expectExact(SaveDraft)

  expect(story.pending[0]?.command.args).toEqual({
    thread: id,
    message: { text: '', mentions: [] },
  })
})

test('a detail from the previous recovery cannot authorize the next retry', () => {
  const story = paused()
    .loaded('thread', fresh)
    .loaded('workspace', { ...offline, reconnectGeneration: 2 })
    .loaded('workspace', { ...resumed, reconnectGeneration: 2 })
    .send(reconnected)
    .expectNone()

  expect(story.subscriptions).not.toContain(recovered)

  story
    .loaded('thread', { ...detail, reconnectGeneration: 2 })
    .subscription(recovered, reconnected)
    .expectExact(SendThreadInput)
})

test('a changed mention disarms delivery even when the user reverses the edit', () => {
  const story = paused()
    .send(AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null }))
    .send(edit)
    .loaded('workspace', resumed)
    .loaded('thread', fresh)
    .send(reconnected)
    .send(retry)
    .expectNone()

  expect(story.model.drafts[id]?.message).toEqual(message)
  expect(story.subscriptions).not.toContain(recovered)
})

test('navigation away and back cannot revive a disconnected send', () => {
  const story = paused()
    .send(AppMessage.RestoredThreadFromHistory({ id: other }))
    .loaded('thread', { ...detail, id: other })
    .loaded('workspace', resumed)
    .send(retry)
    .expectNone()
    .send(AppMessage.RestoredThreadFromHistory({ id }))
    .loaded('thread', fresh)
    .send(reconnected)
    .expectNone()

  expect(story.model.drafts[id]?.message).toEqual(message)

  story.send(retry).expectExact(SendThreadInput)
})

test('a newer thread state requires an explicit retry instead of resuming the old message', () => {
  paused()
    .loaded('thread', { ...fresh, sequence: 3 })
    .loaded('workspace', resumed)
    .send(reconnected)
    .expectNone()
    .loaded('thread', fresh)
    .send(reconnected)
    .expectNone()
    .send(retry)
    .expectExact(SendThreadInput)
})

test('a different receipt cannot clear the pending input', () => {
  const story = start()
    .send(submit)
    .resolve(SaveDraft, Component.noop)
    .resolve(SendThreadInput, InputId.make('unrelated'))
    .expectNone()

  expect(story.model.drafts[id]?.message).toEqual(message)

  story.send(retry).expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId, text, mentions })
})

test('a reload restores a pending request for manual retry only', () => {
  const story = Story.start(AppNoDeps, {
    selected: id,
    initialDrafts: [
      { thread: id, message, submitted: { id, inputId, text, mentions }, pending: true },
    ],
  })
    .loaded('workspace', offline)
    .loaded('thread', fresh)
    .send(AppMessage.DisconnectedDraft({ id, inputId }))
    .loaded('workspace', resumed)
    .send(reconnected)
    .expectNone()

  expect(story.subscriptions).not.toContain(recovered)

  story.send(retry).expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId, text, mentions })
})

test('reloading a cancelled retry keeps the editor and input ID without restoring delivery', async () => {
  const story = start().loaded('workspace', offline).send(submit).expectExact(SaveDraft)
  const record = () => Schema.decodeUnknownSync(SavedDraft)(story.pending[0]?.command.args)

  const initialDrafts = await Effect.gen(function* () {
    yield* SaveDraft.make(record()).effect

    story
      .resolve(SaveDraft, Component.noop)
      .send(AppMessage.CancelledDraftRetry({ id, inputId }))
      .expectExact(SaveDraft)

    yield* SaveDraft.make(record()).effect

    return yield* loadSavedDrafts
  }).pipe(
    Effect.provide(SaveDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.runPromise,
  )

  expect(initialDrafts).toEqual([
    { thread: id, message, submitted: { id, inputId, text, mentions } },
  ])

  const reloaded = Story.start(AppNoDeps, { selected: id, initialDrafts })
    .loaded('workspace', resumed)
    .loaded('thread', fresh)
    .send(reconnected)
    .send(retry)
    .expectNone()
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('replacement') }))
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(reloaded.pending[0]?.command.args).toEqual({ id, inputId: 'original', text, mentions })
})

test('an edit crossing the storage write cannot deliver the earlier input', () => {
  const replacement = { text: 'Do not send this yet', mentions: [] }

  const story = start()
    .send(submit)
    .keepPending(SaveDraft)
    .send(AppMessage.EditedDraft({ id, message: replacement, caret: null }))
    .resolve(SaveDraft, Component.noop)
    .loaded('workspace', offline)
    .loaded('workspace', resumed)
    .loaded('thread', fresh)
    .send(reconnected)
    .send(retry)
    .expectNone()

  expect(story.model.drafts[id]).toMatchObject({ message: replacement, sending: false })
})

test('failed storage never arms an offline retry', () => {
  const story = start()
    .loaded('workspace', offline)
    .send(submit)
    .fail(SaveDraft, 'Unsaved')
    .loaded('workspace', resumed)
    .loaded('thread', fresh)
    .send(reconnected)
    .send(retry)
    .expectNone()

  expect(story.model.drafts[id]).toMatchObject({ message, error: 'Unsaved', sending: false })
})

test('a late unavailable response after reconnect uses the interrupted request only once', () => {
  const story = start()
    .send(submit)
    .resolve(SaveDraft, Component.noop)
    .keepPending(SendThreadInput)
    .loaded('workspace', offline)
    .subscription('disconnected-offline-original', AppMessage.DisconnectedDraft({ id, inputId }))
    .loaded('thread', fresh)
    .loaded('workspace', resumed)
    .send(reconnected)
    .expectExact(SendThreadInput)
    .fail(SendThreadInput, unavailable)
    .subscription(recovered, reconnected)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId, text, mentions })
})

test('stopping the run disarms reconnect even when the run closes before the workspace returns', () => {
  const runId = RunId.make('run')

  const story = paused()
    .loaded('thread', { ...detail, status: 'Running', runId })
    .send(AppMessage.RequestedStop({ id, runId }))
    .resolve(CancelThreadRun, Component.noop)
    .loaded('thread', fresh)
    .loaded('workspace', resumed)
    .send(reconnected)
    .expectNone()

  expect(story.model.drafts[id]?.message).toEqual(message)
})

test('a message to a running thread that was not confirmed can be retried or cancelled during the run', () => {
  const story = start()
    .loaded('thread', { ...detail, status: 'Running', runId: RunId.make('run') })
    .send(submit)
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, unavailable)
    .expectNone()
    .send(retry)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId, text, mentions, steers: true })

  story
    .fail(SendThreadInput, unavailable)
    .send(AppMessage.CancelledDraftRetry({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .loaded('thread', detail)
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('newer') }))
    .expectExact(SaveDraft)

  expect(story.pending[0]?.command.args).toMatchObject({
    submitted: { id, inputId, text, mentions },
  })

  expect(story.pending[0]?.command.args).not.toHaveProperty('submitted.steers')
})

test('Enter and a saved send wait for a pending Stop and keep the message', () => {
  const runId = RunId.make('run')
  const running = { ...detail, status: 'Running' as const, runId }
  const stop = AppMessage.RequestedStop({ id, runId })

  const entered = start()
    .loaded('thread', running)
    .send(stop)
    .keepPending(CancelThreadRun)
    .send(submit)
    .expectExact(CancelThreadRun)

  expect(entered.model.drafts[id]).toMatchObject({ message, sending: false })

  entered
    .resolve(CancelThreadRun, Component.noop)
    .loaded('thread', detail)
    .send(submit)
    .expectExact(SaveDraft)

  const saved = start()
    .loaded('thread', running)
    .send(submit)
    .keepPending(SaveDraft)
    .send(stop)
    .keepPending(CancelThreadRun)
    .resolve(SaveDraft, Component.noop)
    .expectExact(CancelThreadRun)

  expect(saved.model.drafts[id]).toMatchObject({ message, outbox: 'Manual', sending: false })
})

test('reconnect does not answer a question that appeared during the outage', () => {
  paused()
    .loaded('thread', fresh)
    .loaded('workspace', { ...resumed, threads: [{ ...row, status: 'Waiting' }] })
    .send(reconnected)
    .expectNone()
    .loaded('workspace', resumed)
    .loaded('thread', fresh)
    .send(reconnected)
    .expectNone()
})

test('a definite rejection leaves only the editable draft and its retry identity', () => {
  const story = start()
    .send(submit)
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, new WorkspaceError({ reason: 'InvalidInput' }))
    .expectExact(SaveDraft)

  expect(story.pending[0]?.command.args).toEqual({
    thread: id,
    message,
    submitted: { id, inputId, text, mentions },
  })

  story
    .resolve(SaveDraft, Component.noop)
    .loaded('workspace', offline)
    .send(AppMessage.DisconnectedDraft({ id, inputId }))
    .loaded('workspace', resumed)
    .loaded('thread', fresh)
    .send(reconnected)
    .send(retry)
    .expectNone()
})

test('a saved image-only outbox keeps the upload and label for manual retry after Busy', () => {
  const submitted = { id, inputId, text: '', attachmentIds: [imageAttachment.id] }

  const story = Story.start(AppNoDeps, {
    selected: id,
    initialDrafts: [
      {
        thread: id,
        message: { text: '', mentions: [] },
        submitted,
        pending: true,
        imageNames: 'calibration.png',
      },
    ],
  })
    .loaded('workspace', resumed)
    .loaded('thread', { ...fresh, imageInput: true })
    .send(reconnected)
    .expectNone()
    .send(retry)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual(submitted)

  story
    .fail(SendThreadInput, new WorkspaceError({ reason: 'Busy' }))
    .expectNone()
    .loaded('workspace', offline)
    .loaded('workspace', resumed)
    .send(reconnected)
    .expectNone()
    .send(retry)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual(submitted)

  story.resolve(SendThreadInput, inputId).expectExact(SaveDraft)

  expect(story.pending[0]?.command.args).toEqual({
    thread: id,
    message: { text: '', mentions: [] },
    submitted,
    queued: true,
    imageNames: 'calibration.png',
  })
})

test('keeps a restored attachment with its text across checkout repair without automatic redelivery', () => {
  const submitted = { id, inputId, text, mentions, attachmentIds: [imageAttachment.id] }

  const story = Story.start(AppNoDeps, {
    selected: id,
    initialDrafts: [{ thread: id, message, submitted, pending: true }],
  })
    .loaded('workspace', resumed)
    .loaded('thread', { ...fresh, imageInput: true })
    .send(retry)
    .fail(SendThreadInput, new WorkspaceError({ reason: 'WorktreeMissing' }))
    .loaded('workspace', offline)
    .loaded('workspace', resumed)
    .send(reconnected)
    .expectNone()
    .send(retry)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual(submitted)
})
