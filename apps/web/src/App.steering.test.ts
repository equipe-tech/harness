import { expect, test } from 'bun:test'

import { InputId, RunId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import type { ThreadDetail, ThreadSummary } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Story } from 'effect/ui/testing'

import { imageAttachment } from '../../../packages/agent-loop/src/attachment.fixture.ts'
import { SteerThreadRun } from './app-draft-outbox.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { CancelThreadRun, SendThreadInput } from './workspace/components/Composer.ts'
import { ChipTarget } from './workspace/message-draft.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'

const id = ThreadId.make('steering')
const inputId = InputId.make('correction')
const runId = RunId.make('original')
const later = RunId.make('later')

const row: ThreadSummary = {
  id,
  project: '/project',
  projectName: 'project',
  title: 'Check the change',
  provider: 'Codex',
  status: 'Running',
  lastActivityAt: null,
}

const workspace = { threads: [row], preview: false }
const running = { ...threadDetail(row), runId, imageInput: true }
const done = threadDetail({ ...row, status: 'Done' })

const question = {
  runId,
  toolCallId: ToolCallId.make('question'),
  questions: [{ question: 'Proceed?', field: 'ShortText', options: [] }],
} as const

const text = 'Only @app.ts'
const mentions = [{ start: 5, end: 12, target: ChipTarget.File({ path: 'app.ts' }) }]
const message = { text, mentions }
const steer = { id, runId, inputId, text, mentions }
const next = { text: 'Draft for later', mentions: [] }
const edit = AppMessage.EditedDraft({ id, message, caret: null })
const submit = AppMessage.SubmittedDraft({ id, runId, newInputId: inputId })
const retry = AppMessage.RetryQueuedDraft({ id, inputId })
const reconnect = AppMessage.ReconnectedDraft({ id, inputId })
const runChanged = new WorkspaceError({ reason: 'RunChanged' })

const start = (detail: ThreadDetail) =>
  Story.start(AppNoDeps, { selected: id })
    .loaded('workspace', workspace)
    .loaded('thread', detail)
    .send(edit)

const saving = () => start(running).send(submit).expectExact(SaveDraft)

const sending = () => saving().resolve(SaveDraft, Component.noop).expectExact(SteerThreadRun)

test('rejects stale or missing run targets before saving a submission', () => {
  start(running)
    .send(AppMessage.SubmittedDraft({ id, newInputId: inputId }))
    .send(AppMessage.SubmittedDraft({ id, runId: later, newInputId: inputId }))
    .loaded('thread', threadDetail(row))
    .send(submit)
    .loaded('thread', { ...running, status: 'Waiting' })
    .send(submit)
    .loaded('thread', { ...running, starting: true })
    .send(submit)
    .loaded('thread', { ...running, coordinator: ThreadId.make('parent') })
    .send(submit)
    .loaded('thread', running)
    .send(AppMessage.ChangedSettingsSave({ id, saving: true, failure: null }))
    .send(submit)
    .send(AppMessage.ChangedSettingsSave({ id, saving: false, failure: null }))
    .loaded('workspace', { ...workspace, preview: true })
    .loaded('thread', running)
    .send(submit)
    .expectNone()
})

test('does not answer a new question, switch runs or fall back to ordinary send after storage', () => {
  const story = saving()
    .loaded('thread', { ...running, pendingQuestion: question })
    .resolve(SaveDraft, Component.noop)
    .send(retry)
    .loaded('thread', done)
    .send(retry)
    .loaded('thread', { ...running, runId: later })
    .send(retry)
    .expectNone()

  expect(story.model.drafts[id]).toMatchObject({ message, sending: false, outbox: 'Manual' })

  story.loaded('thread', running).send(retry).expectExact(SteerThreadRun)

  expect(story.pending[0]?.command.args).toEqual(steer)
})

test('a run replacement during storage cannot redirect either kind of input', () => {
  saving()
    .loaded('thread', { ...running, runId: later })
    .resolve(SaveDraft, Component.noop)
    .send(retry)
    .expectNone()

  start(done)
    .send(AppMessage.SubmittedDraft({ id, newInputId: inputId }))
    .loaded('thread', running)
    .resolve(SaveDraft, Component.noop)
    .send(retry)
    .expectNone()
})

test('Stop during persistence disarms steering until the run changes', () => {
  const story = saving()
    .keepPending(SaveDraft)
    .send(AppMessage.RequestedStop({ id, runId }))
    .keepPending(CancelThreadRun)
    .resolve(SaveDraft, Component.noop)
    .send(retry)
    .resolve(CancelThreadRun, Component.noop)
    .send(retry)
    .send(submit)
    .expectNone()

  expect(story.model.drafts[id]?.message).toEqual(message)
})

test('keeps the rejected draft and reuses the identity only for the same operation and run', () => {
  const story = sending()
    .fail(SteerThreadRun, new WorkspaceError({ reason: 'Busy' }))
    .resolve(SaveDraft, Component.noop)
    .send(AppMessage.SubmittedDraft({ id, runId, newInputId: InputId.make('retry') }))
    .resolve(SaveDraft, Component.noop)
    .expectExact(SteerThreadRun)

  expect(story.pending[0]?.command.args).toEqual(steer)

  story.fail(SteerThreadRun, runChanged).resolve(SaveDraft, Component.noop)

  expect(story.model.drafts[id]).toMatchObject({ message, sending: false, error: 'RunChanged' })

  story
    .loaded('thread', { ...running, runId: later })
    .send(AppMessage.SubmittedDraft({ id, runId: later, newInputId: InputId.make('second') }))
    .resolve(SaveDraft, Component.noop)
    .expectExact(SteerThreadRun)

  expect(story.pending[0]?.command.args).toEqual({ ...steer, runId: later, inputId: 'second' })

  story
    .fail(SteerThreadRun, runChanged)
    .resolve(SaveDraft, Component.noop)
    .loaded('thread', done)
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('ordinary') }))
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId: 'ordinary', text, mentions })
})

test('only a user message can settle a steer and its queued echo wins over late rejection', () => {
  const story = sending()
    .keepPending(SteerThreadRun)
    .loaded('thread', {
      ...running,
      timeline: [
        {
          _tag: 'Answer',
          sequence: 1,
          inputId,
          questions: ['Proceed?'],
          reply: { _tag: 'Text', text },
        },
      ],
    })

  expect(story.subscriptions).not.toContain('echo-steering-correction')

  story
    .loaded('thread', {
      ...running,
      timeline: [
        { _tag: 'Message', role: 'User', sequence: 2, inputId, text, sentAt: null, queued: true },
      ],
    })
    .subscription('echo-steering-correction', AppMessage.EchoedDraft({ id, inputId }))
    .resolve(SaveDraft, Component.noop)
    .send(AppMessage.EditedDraft({ id, message: next, caret: null }))
    .fail(SteerThreadRun, runChanged)
    .expectNone()

  expect(story.model.drafts[id]).toMatchObject({ message: next, sending: false, error: null })
})

const reconnecting = { ...workspace, reconnecting: true as const, reconnectGeneration: 1 }
const connected = { ...workspace, reconnectGeneration: 1 }
const fresh = { ...running, reconnectGeneration: 1 }

const offline = () =>
  start(running)
    .loaded('workspace', reconnecting)
    .send(submit)
    .resolve(SaveDraft, Component.noop)
    .loaded('workspace', connected)

test('reconnect requires fresh detail for the original run even for manual retry', () => {
  const story = offline()
    .send(reconnect)
    .send(retry)
    .expectNone()
    .loaded('thread', fresh)
    .subscription('reconnected-steering-correction', reconnect)
    .expectExact(SteerThreadRun)

  expect(story.pending[0]?.command.args).toEqual(steer)

  offline()
    .loaded('thread', { ...fresh, runId: later })
    .send(reconnect)
    .send(retry)
    .loaded('thread', fresh)
    .send(reconnect)
    .expectNone()
})

test('reload retries the exact steer with attachments only against its original run', () => {
  const input = { ...steer, attachmentIds: [imageAttachment.id] }

  const story = Story.start(AppNoDeps, {
    selected: id,
    initialDrafts: [{ thread: id, message, steer: input, pending: true }],
  })
    .loaded('workspace', workspace)
    .loaded('thread', done)
    .send(retry)
    .loaded('thread', { ...running, runId: later })
    .send(retry)
    .expectNone()
    .loaded('thread', running)
    .send(retry)
    .expectExact(SteerThreadRun)

  expect(story.pending[0]?.command.args).toEqual(input)

  story
    .fail(SteerThreadRun, new WorkspaceError({ reason: 'Busy' }))
    .send(retry)
    .expectExact(SteerThreadRun)

  expect(story.pending[0]?.command.args).toEqual(input)
})

test('dismissing a stale receipt after reload keeps a newer edit and unlocks explicit send', () => {
  const story = Story.start(AppNoDeps, {
    selected: id,
    initialDrafts: [{ thread: id, message: next, steer, queued: true }],
  })
    .loaded('workspace', workspace)
    .loaded('thread', done)
    .send(retry)
    .expectNone()
    .send(AppMessage.CancelledDraftRetry({ id, inputId }))
    .expectExact(SaveDraft)

  expect(story.pending[0]?.command.args).toEqual({ thread: id, message: next })

  story
    .resolve(SaveDraft, Component.noop)
    .send(AppMessage.SubmittedDraft({ id, newInputId: InputId.make('next') }))
    .resolve(SaveDraft, Component.noop)
    .expectExact(SendThreadInput)

  expect(story.pending[0]?.command.args).toEqual({ id, inputId: 'next', text: next.text })
})
