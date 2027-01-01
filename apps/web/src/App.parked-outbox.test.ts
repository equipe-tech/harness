import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { AsyncResult } from 'effect/reactivity'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { threadDetail, threadSummary, userMessage } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { loadSavedDrafts, SaveDraft, SavedDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('coordinator')
const sideId = ThreadId.make('side')
const inputId = InputId.make('original')
const text = 'Keep this exact reply'
const message = { text, mentions: [] }
const parent = threadDetail(threadSummary({ id }))

const side = threadDetail(
  threadSummary({
    id: sideId,
    coordinator: id,
    sideChat: { access: 'ReadOnly' },
  }),
)

const workspace = { threads: [parent, side], preview: false }

const directory = {
  active: 'studio',
  entries: [
    {
      id: 'local',
      name: 'Local',
      threads: [],
      projects: [],
      state: 'Online' as const,
      stale: false,
    },
    {
      id: 'studio',
      name: 'Studio',
      threads: workspace.threads,
      projects: [],
      state: 'Online' as const,
      stale: false,
    },
  ],
  preparing: null,
}

const switchEnvironment = (parked: boolean) =>
  AppMessage.ReceivedEnvironments({ directory, parked, focused: !parked })

const retry = (id: ThreadId) => AppMessage.RetryQueuedDraft({ id, inputId })
const unavailable = new WorkspaceError({ reason: 'Unavailable' })
const timeline = (inputId: InputId) => [{ ...userMessage(1, text), inputId }]
const decodeDraft = Schema.decodeUnknownSync(SavedDraft)

const start = () =>
  Story.start(AppNoDeps, { selected: id, directory })
    .loaded('workspace', workspace)
    .keepPending('projects')
    .loaded('thread', parent)
    .send(AppMessage.PickedThread({ id }))
    .resolve(RememberThread, undefined)

const submit = (story: ReturnType<typeof start>, id: ThreadId) =>
  story
    .send(AppMessage.EditedDraft({ id, message, caret: null }))
    .send(AppMessage.SubmittedDraft({ id, newInputId: inputId }))
    .expectExact(SaveDraft)

const submitSide = (story: ReturnType<typeof start>) =>
  submit(story.send(AppMessage.OpenedSideChat({ id: sideId })).loaded('sideChat', side), sideId)

const sideWatch = { id: sideId, preview: false }

test('returning to the same node before the draft save finishes still requires one manual send', () => {
  const story = submit(start(), id)
    .keepPending(SaveDraft)
    .send(switchEnvironment(true))
    .send(switchEnvironment(false))
    .resolve(SaveDraft, Component.noop)
    .expectNone()

  expect(story.model.drafts[id]).toMatchObject({ message, sending: false, outbox: 'Manual' })

  story.send(retry(id)).keepPending(SendThreadInput).send(retry(id)).expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId, text })
})

test('a parked coordinator echo clears a reply with a lost receipt from memory and storage', async () => {
  const story = submit(start(), id)
  const pending = decodeDraft(story.pending[0]?.command.args)

  story
    .resolve(SaveDraft, Component.noop)
    .keepPending(SendThreadInput)
    .send(switchEnvironment(true))
    .fail(SendThreadInput, unavailable)
    .expectNone()

  expect(story.model.drafts[id]).toMatchObject({ message, sending: false, outbox: 'Manual' })

  story.loaded('thread', { ...parent, sequence: 1, timeline: timeline(InputId.make('another')) })

  expect(story.subscriptions).not.toContain('echo-coordinator-original')

  story
    .loaded('thread', { ...parent, sequence: 2, timeline: timeline(inputId) })
    .subscription('echo-coordinator-original', AppMessage.EchoedDraft({ id, inputId }))
    .expectExact(SaveDraft)

  expect(story.model.drafts[id]).toMatchObject({
    message: { text: '', mentions: [] },
    submission: null,
    sending: false,
    outbox: null,
  })

  const confirmed = decodeDraft(story.pending[0]?.command.args)

  await Effect.gen(function* () {
    yield* SaveDraft.make(pending).effect

    expect(yield* loadSavedDrafts).toEqual([
      { thread: id, message, submitted: { id, inputId, text }, pending: true },
    ])

    yield* SaveDraft.make(confirmed).effect

    expect(yield* loadSavedDrafts).toEqual([])
  }).pipe(
    Effect.provide(SaveDraft.layer.pipe(Layer.provideMerge(KeyValueStore.layerMemory))),
    Effect.timeout('30 seconds'),
    Effect.runPromise,
  )

  story.resolve(SaveDraft, Component.noop).send(retry(id)).expectNone()
})

test('a parked side chat settles its own echo before the failed receipt', () => {
  const story = submitSide(start())
    .resolve(SaveDraft, Component.noop)
    .keepPending(SendThreadInput)
    .send(switchEnvironment(true))
    .loaded('sideChat', { ...side, sequence: 1, timeline: timeline(inputId) })
    .subscription('echo-side-original', AppMessage.EchoedDraft({ id: sideId, inputId }))
    .expectExact(SendThreadInput, SaveDraft)

  expect(story.pending[1]?.command.args).toEqual({
    thread: sideId,
    message: { text: '', mentions: [] },
  })

  story
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, unavailable)
    .send(retry(sideId))
    .expectNone()

  expect(story.model.drafts[sideId]).toMatchObject({ submission: null, outbox: null })
})

test('a parked node watches only the pending side reply after the side chat is closed', () => {
  const worker = threadDetail(threadSummary({ id: ThreadId.make('worker'), coordinator: id }))

  const story = submitSide(start())
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, unavailable)
    .loaded('workspace', { ...workspace, threads: [...workspace.threads, worker] })
    .send(AppMessage.OpenedWorker({ id: worker.id }))
    .loaded('worker', worker)
    .send(switchEnvironment(true))

  const threadWatches = () =>
    story.queryInfo
      .filter(({ query, args }) => query === 'workspace/GetThread' && args !== undefined)
      .flatMap(({ args }) => args)

  expect(threadWatches()).toEqual([sideWatch])

  story
    .loaded('parkedReplies', sideWatch, { ...side, sequence: 1, timeline: timeline(inputId) })
    .subscription('echo-side-original', AppMessage.EchoedDraft({ id: sideId, inputId }))
    .resolve(SaveDraft, Component.noop)
    .expectNone()

  expect(threadWatches()).toEqual([])
})

test('a detached side watch cannot confirm a coordinator reply with the same input ID', () => {
  const story = submit(start(), id)
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, unavailable)

  submitSide(story)
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, unavailable)
    .send(AppMessage.OpenedWorkerOverview())
    .send(switchEnvironment(true))
    .loaded('parkedReplies', sideWatch, { ...parent, sequence: 1, timeline: timeline(inputId) })

  expect(story.subscriptions.filter((key) => key.startsWith('echo-'))).toEqual([])
})

test('a stale retry action does not send while the node is parked', () => {
  submit(start(), id)
    .resolve(SaveDraft, Component.noop)
    .fail(SendThreadInput, unavailable)
    .send(switchEnvironment(true))
    .send(retry(id))
    .expectNone()
})

test('reopening an offline node retains both transcripts and allows editing without sending', () => {
  const offlineDirectory = {
    ...directory,
    entries: directory.entries.map((entry) =>
      entry.id === 'studio' ? { ...entry, state: 'Offline' as const, stale: true } : entry,
    ),
  }

  const story = start()
    .loaded('thread', { ...parent, sequence: 1, timeline: [userMessage(1, 'Parent reply')] })
    .send(AppMessage.OpenedSideChat({ id: sideId }))
    .loaded('sideChat', { ...side, sequence: 1, timeline: [userMessage(1, 'Side reply')] })
    .send(switchEnvironment(true))

  expect(AsyncResult.isInitial(story.queries.thread)).toBe(true)
  expect(AsyncResult.isInitial(story.queries.sideChat)).toBe(true)

  story.loaded('workspace', { ...workspace, reconnecting: true }).send(
    AppMessage.ReceivedEnvironments({
      directory: offlineDirectory,
      parked: false,
      focused: true,
    }),
  )

  expect(story.queries.thread).toMatchObject({
    _tag: 'Success',
    value: { id, timeline: [{ text: 'Parent reply' }] },
  })

  expect(story.queries.sideChat).toMatchObject({
    _tag: 'Success',
    value: { id: sideId, timeline: [{ text: 'Side reply' }] },
  })

  story
    .send(AppMessage.EditedDraft({ id: sideId, message, caret: null }))
    .send(AppMessage.SubmittedDraft({ id: sideId, newInputId: inputId }))
    .expectNone()

  expect(story.model.drafts[sideId]?.message).toEqual(message)
})
