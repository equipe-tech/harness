import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail } from '@harness/contracts/workspace-rpc'
import { Effect } from 'effect'
import { KeyValueStore } from 'effect/persistence'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { threadDetail, threadSummary, userMessage, workspaceOf } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { SendThreadInput } from './workspace/components/Composer.ts'
import { FocusThreadComposer } from './workspace/composer-field.ts'
import { loadSavedDrafts, SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('thread-reply')
const inputId = InputId.make('first')

const response = {
  thread: id,
  reply: 2,
  text: 'The plan has two steps.',
  start: 0,
  end: 23,
  prefix: '',
  suffix: '',
}

const mention = { start: 0, end: 23, target: { _tag: 'Reply' as const, response } }

const thread: ThreadDetail = {
  ...threadDetail(threadSummary({ id, title: 'Plan' })),
  sequence: 3,
  timeline: [
    userMessage(1, 'Plan it.'),
    { _tag: 'Message', sequence: 2, role: 'Assistant', text: response.text, sentAt: null },
    { ...userMessage(3, 'The plan has two steps. Do both.'), mentions: [mention] },
  ],
}

const replied = AppMessage.RepliedToResponse({ thread: id, response })
const cancelled = AppMessage.CancelledReply({ thread: id })

const edit = (text: string) =>
  AppMessage.EditedDraft({ id, message: { text, mentions: [] }, caret: null, rejected: [] })

const submit = (input = inputId) => AppMessage.SubmittedDraft({ id, newInputId: input })

const open = (detail = thread) =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspaceOf(detail))
    .loaded('thread', detail)

const replying = (text: string) =>
  open().send(edit(text)).send(replied).resolve(FocusThreadComposer, Component.noop)

test('cancelling a reply leaves the written text, and a later reply replaces an earlier one', () => {
  const other = { ...response, reply: 9 }
  const story = replying('Do both.')

  expect(story.model.drafts[id]?.reply).toEqual(response)

  story.send(AppMessage.RepliedToResponse({ thread: id, response: other }))

  expect(story.model.drafts[id]?.reply).toEqual(other)

  story.resolve(FocusThreadComposer, Component.noop).send(cancelled)

  expect(story.model.drafts[id]).toMatchObject({ reply: null, message: { text: 'Do both.' } })
})

test('a failed send keeps the reply, and sending again repeats the same input', () => {
  const story = replying('Do both.').send(submit()).resolve(SaveDraft, Component.noop)

  const first = story.pending.at(-1)?.command.args

  expect(first).toEqual({
    id,
    inputId,
    text: 'The plan has two steps. Do both.',
    mentions: [mention],
  })

  story
    .fail(SendThreadInput, new WorkspaceError({ reason: 'ServerOutdated' }))
    .resolve(SaveDraft, Component.noop)
    .send(submit(InputId.make('second')))
    .resolve(SaveDraft, Component.noop)

  expect(story.pending.at(-1)?.command.args).toEqual(first)

  story.resolve(SendThreadInput, inputId)

  expect(story.model.drafts[id]).toMatchObject({ reply: null, message: { text: '' } })
})

test('a reply alone is not sent, and neither is a message that no longer fits with it', () => {
  for (const text of ['', 'x'.repeat(threadInputLength)]) {
    const story = replying(text).send(submit())

    expect(story.model.drafts[id]).toMatchObject({ sending: false, reply: response })
  }
})

test('recalling an earlier prompt keeps the pending reply and drops the one of that prompt', () => {
  const pending = { ...response, reply: 9 }

  const story = open()
    .send(AppMessage.RepliedToResponse({ thread: id, response: pending }))
    .resolve(FocusThreadComposer, Component.noop)
    .send(AppMessage.SteppedPromptHistory({ id, step: 'Previous' }))

  expect(story.model.drafts[id]).toMatchObject({
    reply: pending,
    message: { text: 'Do both.', mentions: [] },
  })
})

test('an open question refuses a reply because its answer would not carry it', () => {
  const question = {
    runId: RunId.make('run'),
    toolCallId: ToolCallId.make('ask'),
    questions: [{ question: 'Which step?', field: 'ShortText' as const, options: [] }],
  }

  const story = open({ ...thread, status: 'Waiting', pendingQuestion: question }).send(replied)

  expect(story.model.drafts[id]?.reply ?? null).toBe(null)
})

test('a reply without text is saved and comes back with its draft', async () => {
  const story = replying('').subscription('draft-save', AppMessage.ElapsedDraftSaveDelay())
  const saved = story.pending.at(-1)?.command.args

  expect(saved).toEqual({ thread: id, message: { text: '', mentions: [] }, reply: response })

  const drafts = await Effect.gen(function* () {
    yield* SaveDraft.make({ thread: id, message: { text: '', mentions: [] }, reply: response })
      .effect

    return yield* loadSavedDrafts
  }).pipe(
    Effect.provide(SaveDraft.layer),
    Effect.provide(KeyValueStore.layerMemory),
    Effect.runPromise,
  )

  const restored = Story.start(AppNoDeps, { selected: id, initialDrafts: drafts })

  expect(restored.model.drafts[id]?.reply).toEqual(response)
})
