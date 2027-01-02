import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Schema } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { AnnounceFanout } from './app-fanout-toast.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { CreateThread } from './workspace/components/NewChat.ts'
import { blankNewChatDraft } from './workspace/new-chat-draft.ts'
import type { NewChatDraft } from './workspace/new-chat-draft.ts'
import { loadNewChatDraft, SaveNewChatDraft } from './workspace/saved-drafts.ts'

const settings = (model: string) => ({ model, thinking: 'low', speed: 'standard' })

const request = (model: string, group?: string) => ({
  ...settings(model),
  inputId: InputId.make(`${model}-input`),
  text: 'Review the import',
  project: '/atlas',
  checkout: { _tag: 'NewWorktree', base: 'main' } as const,
  ...(group !== undefined && { group }),
})

const sentDraft = (group?: string): NewChatDraft => ({
  ...blankNewChatDraft,
  project: '/atlas',
  ...(group !== undefined && { group }),
  message: { text: 'Review the import', mentions: [] },
  settings: settings('sol'),
  fanout: {
    models: [settings('sol'), settings('opus')],
    submitted: [request('sol', group), request('opus', group)],
  },
})

const typed = (text: string): NewChatDraft => ({
  ...blankNewChatDraft,
  project: '/atlas',
  message: { text, mentions: [] },
})

const edit = (draft: NewChatDraft | null) => AppMessage.ChangedNewChatDraft({ draft })

const sent = (group?: string) => {
  const story = Story.start(AppNoDeps, { selected: null })
    .keepPending('workspace')
    .send(AppMessage.StartedChat(group === undefined ? {} : { project: '/atlas', group }))

  return story
    .send(
      AppMessage.SubmittedFanout({
        start: story.model.chatStart,
        draft: sentDraft(group),
        starts: [
          { request: request('sol', group), name: 'Sol' },
          { request: request('opus', group), name: 'Opus' },
        ],
      }),
    )
    .expectExact(SaveNewChatDraft, CreateThread, CreateThread)
}

const lost = new WorkspaceError({ reason: 'Unavailable' })

const firstStarts = (story: ReturnType<typeof sent>) =>
  story.resolve(SaveNewChatDraft, Component.noop).resolve(CreateThread, ThreadId.make('sol'))

const isDraftSave = Schema.is(Schema.Struct({ key: Schema.String, draft: Schema.Unknown }))

const saved = (story: ReturnType<typeof sent>) =>
  story
    .subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
    .pending.flatMap(({ command }) => (isDraftSave(command.args) ? [command.args] : []))

test('sends each model once, stays in New chat and clears the stored prompt after every start', () => {
  const story = sent()

  expect(
    story.pending.flatMap(({ command }) =>
      command.name === 'workspace/CreateThread' ? [command.args] : [],
    ),
  ).toMatchObject([request('sol'), request('opus')])

  const settled = firstStarts(story).resolve(CreateThread, ThreadId.make('opus'))

  expect(settled.model).toMatchObject({
    composing: true,
    selected: null,
    newChatDraft: null,
    fanouts: [],
  })

  expect(settled.pending.map(({ command }) => command.args)).toMatchObject([
    { type: 'started', title: 'Started 2 threads in background' },
  ])

  expect(saved(settled.keepPending(AnnounceFanout))).toMatchObject([{ draft: null }])
})

test('a failed start brings back the prompt with only its model and request', () => {
  const story = firstStarts(sent())
  const before = story.model.chatStart
  const settled = story.fail(CreateThread, lost)

  expect(settled.model).toMatchObject({
    chatStart: before + 1,
    newChatDraft: {
      message: { text: 'Review the import' },
      settings: { model: 'opus' },
      fanout: { models: [{ model: 'opus' }], submitted: [{ inputId: 'opus-input' }] },
    },
  })

  expect(settled.pending.map(({ command }) => command.args)).toMatchObject([
    { title: 'Started 1 thread in background' },
  ])
})

test('a failure keeps a newer message and offers the unsent prompt again', () => {
  const story = firstStarts(sent())
    .keepPending(CreateThread)
    .send(edit(typed('Newer')))
    .fail(CreateThread, lost)

  const [run] = story.model.fanouts

  expect(story.model.newChatDraft?.message.text).toBe('Newer')

  const restore = AppMessage.RestoredFanout({ id: run?.id ?? InputId.make('missing') })

  expect(story.send(restore).model.newChatDraft?.message.text).toBe('Newer')

  expect(story.send(edit(null)).send(restore).model.newChatDraft).toMatchObject({
    message: { text: 'Review the import' },
    fanout: { models: [{ model: 'opus' }], submitted: [{ inputId: 'opus-input' }] },
  })
})

test('a failure after leaving New chat announces it and keeps the prompt for New chat', () => {
  const story = firstStarts(sent())
    .keepPending(CreateThread)
    .send(AppMessage.PickedThread({ id: ThreadId.make('other') }))

  const settled = story.fail(CreateThread, lost)

  expect(settled.model.newChatDraft?.message.text).toBe('Review the import')

  expect(
    settled.pending.flatMap(({ command }) =>
      command.name === 'app/AnnounceFanout' ? [command.args] : [],
    ),
  ).toMatchObject([{ type: 'started' }, { type: 'unsent', title: 'Could not start Opus' }])
})

test('a reload in the middle restores the unconfirmed models with their input IDs', async () => {
  const [write] = saved(firstStarts(sent()).keepPending(CreateThread))

  const stored = {
    key: 'harness/new-chat-draft',
    draft: { fanout: { models: [settings('opus')] } },
  }

  expect(write).toMatchObject(stored)

  const restored = await Effect.runPromise(
    Effect.gen(function* () {
      const store = yield* KeyValueStore.KeyValueStore

      yield* store.set('harness/new-chat-draft', JSON.stringify(write?.draft))

      return yield* loadNewChatDraft
    }).pipe(Effect.provide(KeyValueStore.layerMemory)),
  )

  expect(restored?.message.text).toBe('Review the import')

  expect(restored?.fanout?.submitted).toEqual([request('opus')])
})

test('clearing a newer message during the starts stores the sent prompt again', () => {
  const story = sent()
    .resolve(SaveNewChatDraft, Component.noop)
    .keepPending(CreateThread)
    .send(edit(typed('Newer')))

  expect(saved(story)).toMatchObject([{ draft: { message: { text: 'Newer' } } }])

  const cleared = story.resolve(SaveNewChatDraft, Component.noop).send(edit(null))

  expect(saved(cleared)).toMatchObject([{ draft: { message: { text: 'Review the import' } } }])
})

test('a send from a group starts every thread in the group and restores only its draft', () => {
  const story = sent('reviews')
  const key = '["/atlas","reviews"]'

  expect(story.pending.map(({ command }) => command.args)).toMatchObject([
    { key: `harness/new-chat-draft/${key}` },
    { model: 'sol', group: 'reviews' },
    { model: 'opus', group: 'reviews' },
  ])

  const settled = firstStarts(story).fail(CreateThread, lost)

  expect(settled.model.newChatDraft).toBeNull()

  expect(settled.model.groupDrafts[key]?.draft).toMatchObject({
    group: 'reviews',
    fanout: { models: [{ model: 'opus' }] },
  })
})
