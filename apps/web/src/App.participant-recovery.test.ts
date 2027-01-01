import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import type { ThreadSummary } from '@harness/contracts/workspace-rpc'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { FocusField } from '#components/Input'
import { ReturnFocus } from '#components/ReturnFocus'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage, AppModel } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  firstInput,
  host,
  hostId,
  participantScene,
  participantStory,
  participantView,
  received,
  reviewer,
  reviewerId,
  testerId,
} from './participants.fixture.ts'
import { participantPanel } from './workspace/components/ParticipantPanel.ts'
import { idleArchiveChange } from './workspace/components/ThreadArchive.ts'
import { CreateParticipant, DirectParticipant } from './workspace/participant-commands.ts'
import { participantDraft, participantsOf } from './workspace/participants.ts'
import { SaveDraft } from './workspace/saved-drafts.ts'
import { SaveParticipantDraft } from './workspace/saved-participant-drafts.ts'
import { openedParticipants } from './workspace/worker-panel.ts'

const conversation = hostId
const createdId = ThreadId.make('thread-from-the-server')

const adding = () =>
  participantStory(participantView(), {}, [reviewer])
    .send(AppMessage.OpenedParticipantForm({ conversation, id: testerId }))
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)
    .keepPending(CreateParticipant)

const targetOf = (story: ReturnType<typeof adding>) =>
  story.model.participants.drafts[hostId]?.target

const refused = {
  participant: reviewerId,
  inputId: firstInput,
  text: 'Check the diff',
  status: 'Failed',
  reason: 'NotFound',
  unconfirmed: false,
} as const

test('a recipient chosen while a participant is being added stays chosen when the addition lands', () => {
  const chosen = () =>
    adding()
      .send(AppMessage.PickedRecipient({ conversation, participant: reviewerId }))
      .resolve(HtmlCommand.Focus, { found: true })

  expect(targetOf(chosen().resolve(CreateParticipant, createdId))).toBe(reviewerId)

  const live = chosen()
    .send(received(participantView({ participants: [reviewerId, createdId] })))
    .resolve(CreateParticipant, createdId)

  expect(targetOf(live)).toBe(reviewerId)

  const cleared = adding()
    .send(AppMessage.EditedParticipantText({ conversation, text: 'R' }))
    .send(AppMessage.EditedParticipantText({ conversation, text: '' }))
    .resolve(CreateParticipant, createdId)

  expect(targetOf(cleared)).toBe(reviewerId)
})

test('focusing the message field while a participant is being added keeps the shown recipient', () => {
  const story = adding()
  const view = participantView()

  const Panel = Html.component({
    name: 'ParticipantPanelScene',
    model: AppModel,
    message: AppMessage,
  }).make({
    init: () => story.model,
    update: ($, message) =>
      AppNoDeps.update($.model, message, { selected: hostId }, story.results).model,
    view: (h, model) => {
      const draft = participantDraft(model.participants, hostId)
      const participants = participantsOf(view, draft, [reviewer])

      return h.main.children(
        participantPanel(
          h,
          { conversation, title: host.title, view, draft, shares: {}, participants, live: true },
          model,
        ),
        h.button
          .on(
            'click',
            AppMessage.AddedParticipant({ conversation, id: testerId, participant: createdId }),
          )
          .children('Finish adding'),
      )
    },
  })

  const field = HtmlLocator.label('Message Reviewer')
  const container = '.participants'
  const returns = ReturnFocus({ container, target: '.message-field, .participant-heading' })

  HtmlScene.start(Panel, {})
    .expectMount(FocusField())
    .expectMount(button('Cancel'), returns)
    .expectMount(button('Adding…'), returns)
    .expectMount(field, ReturnFocus({ container, target: '.participant-heading' }))
    .focus(field)
    .click(button('Finish adding'))
    .expect(button('Message Participant 1'))
    .toHaveAttribute('aria-pressed', 'false')
    .expect(field)
    .toExist()
})

const removed = () =>
  adding()
    .send(AppMessage.EditedParticipantText({ conversation, text: 'Half written' }))
    .fail(CreateParticipant, new WorkspaceError({ reason: 'Unavailable' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)
    .fail(CreateParticipant, new WorkspaceError({ reason: 'NotFound' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .expectNone()

test('a participant deleted before its addition was confirmed is never requested again', () => {
  const story = removed()
    .send(AppMessage.EditedParticipantTitle({ conversation, title: 'Second reviewer' }))
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)

  const request = story.pending.at(-1)?.command.args

  expect(request).toMatchObject({ conversation: 'host', title: 'Second reviewer' })
  expect(request).not.toMatchObject({ id: testerId })
})

test('a deleted participant offers a new addition and keeps what the user wrote', () => {
  participantScene(participantView(), removed().model.participants.drafts[hostId], [reviewer])
    .expect(button('Try again'))
    .toBeAbsent()
    .expect(HtmlLocator.role('alert'))
    .toHaveText(/no longer available/u)
    .expect(button('Add participant'))
    .toBeEnabled()
    .expect(HtmlLocator.label('Participant name'))
    .toHaveValue('Participant 1')
    .expect(HtmlLocator.label('Message Reviewer'))
    .toHaveValue('Half written')
})

test('deleting a conversation erases its participant draft from memory and storage', () => {
  const story = participantStory(participantView(), { text: 'Private', outgoing: refused })
    .send(AppMessage.EditedParticipantText({ conversation, text: 'Private text' }))
    .send(AppMessage.DeletedThread({ id: hostId, worktree: { _tag: 'None' } }))
    .keepPending(SaveDraft)

  expect(story.model.participants.drafts[hostId]).toBeUndefined()
  expect(story.model.participants.unsaved).toEqual([])
  expect(story.model.participants.saving).toBe(1)

  expect(story.pending.map(({ command }) => command.args)).toContainEqual({
    conversation: 'host',
    text: '',
    target: null,
    form: null,
    outgoing: null,
    deleted: true,
  })
})

test('text stays reachable after the only participant leaves the conversation', () => {
  participantScene(participantView({ participants: [] }), { target: reviewerId, outgoing: refused })
    .expect(HtmlLocator.role('region', { name: 'Messages with participants' }))
    .toHaveText(/Check the diff/u)
    .expect(button('Edit'))
    .toBeEnabled()

  participantScene(participantView({ participants: [] }), { target: reviewerId, text: 'Half' })
    .expect(HtmlLocator.label('Message a participant'))
    .toHaveValue('Half')
    .expect(button('Send to a participant'))
    .toBeDisabled()
})

const reopening = (thread: ThreadSummary, archives: AppModel['archives'] = {}) =>
  HtmlScene.start(AppNoDeps, { selected: hostId }).given(
    (model) => ({
      ...model,
      archives,
      workerPanel: openedParticipants(model.workerPanel, hostId),
    }),
    { workspace: { threads: [thread, reviewer], preview: false }, thread: threadDetail(thread) },
  )

test('participants load only after the server confirms that the conversation is active', () => {
  const loading = HtmlLocator.role('progressbar', { name: 'Loading participants' })
  const archived = { ...host, archivedAt: 5 }

  const unarchiving = {
    [hostId]: { ...idleArchiveChange, sending: true, target: 'Active' as const },
  }

  reopening(archived).expect(loading).toBeAbsent()

  reopening(archived, unarchiving).expect(loading).toBeAbsent()

  reopening(host, unarchiving).expect(loading).toExist()
})

test('a refusal with collaboration on never says that collaboration is off', () => {
  const outgoing = { ...refused, reason: 'Unauthorized' } as const
  const log = HtmlLocator.role('region', { name: 'Messages with participants' })

  participantScene(participantView(), { outgoing })
    .expect(log)
    .toHaveText(/unlock Harness again/u)

  participantScene(participantView({ collaboration: false }), { outgoing })
    .expect(log)
    .toHaveText(/"Let agents work with other threads" is off/u)
})

const unsavedMessage = () =>
  participantStory(participantView(), { text: 'Check the diff' })
    .send(AppMessage.SubmittedParticipantMessage({ conversation, inputId: firstInput }))
    .expectExact(SaveParticipantDraft)
    .fail(SaveParticipantDraft, 'Unsaved')
    .expectNone()

test('a message that the browser cannot keep stays local until a retry saves the same one', () => {
  const story = unsavedMessage()

  expect(story.model.participants.drafts[hostId]?.outgoing).toEqual({
    participant: reviewerId,
    inputId: firstInput,
    text: 'Check the diff',
    status: 'Failed',
    reason: 'Unsaved',
    unconfirmed: false,
  })

  story
    .send(AppMessage.EditedParticipantText({ conversation, text: 'Next' }))
    .send(AppMessage.RetriedParticipantMessage({ conversation, inputId: firstInput }))
    .expectExact(SaveParticipantDraft)
    .fail(SaveParticipantDraft, 'Unsaved')
    .expectNone()
    .send(AppMessage.RetriedParticipantMessage({ conversation, inputId: firstInput }))
    .resolve(SaveParticipantDraft, Component.noop)
    .expectExact(DirectParticipant)

  expect(story.pending[0]?.command.args).toEqual({
    conversation: 'host',
    participant: reviewerId,
    inputId: 'input-1',
    text: 'Check the diff',
  })

  expect(story.model.participants.drafts[hostId]?.text).toBe('Next')
})

test('a message that was never sent says so and can return to the field', () => {
  const story = unsavedMessage()

  participantScene(participantView(), story.model.participants.drafts[hostId])
    .expect(HtmlLocator.role('alert'))
    .toHaveText('Message not sent. Free up browser storage or allow site data, then try again.')
    .expect(button('Try again'))
    .toBeEnabled()
    .expect(button('Edit'))
    .toBeEnabled()

  story
    .send(AppMessage.ReopenedParticipantMessage({ conversation, inputId: firstInput }))
    .resolve(HtmlCommand.Focus, { found: true })

  expect(story.model.participants.drafts[hostId]).toMatchObject({
    text: 'Check the diff',
    target: reviewerId,
    outgoing: null,
  })
})

test('a participant is not created until the browser keeps the key that a retry needs', () => {
  const story = participantStory(participantView(), {}, [reviewer])
    .send(AppMessage.OpenedParticipantForm({ conversation, id: testerId }))
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .fail(SaveParticipantDraft, 'Unsaved')
    .expectNone()

  participantScene(participantView(), story.model.participants.drafts[hostId], [reviewer])
    .expect(HtmlLocator.role('alert'))
    .toHaveText(
      'Participant not added. Free up browser storage or allow site data, then try again.',
    )
    .expect(button('Try again'))
    .toBeEnabled()

  story
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)
    .fail(CreateParticipant, new WorkspaceError({ reason: 'Unavailable' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .fail(SaveParticipantDraft, 'Unsaved')
    .expectNone()
    .send(AppMessage.EditedParticipantTitle({ conversation, title: 'Another' }))
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)
    .expectExact(CreateParticipant)

  expect(story.pending[0]?.command.args).toMatchObject({ id: testerId, title: 'Participant 1' })
})

test('a listed thread never settles an addition through the key of its request', () => {
  const pending = adding().send(
    received(participantView({ participants: [reviewerId, testerId, createdId] })),
  )

  expect(pending.model.participants.drafts[hostId]).toMatchObject({
    form: { id: testerId, status: 'Sending' },
    target: null,
  })

  const settled = pending
    .resolve(CreateParticipant, createdId)
    .resolve(SaveParticipantDraft, Component.noop)

  expect(settled.model.participants.drafts[hostId]).toMatchObject({
    form: null,
    target: createdId,
    added: [],
  })
})

test('a retry that confirms an addition keeps the recipient chosen in the meantime', () => {
  const story = adding()
    .fail(CreateParticipant, new WorkspaceError({ reason: 'Unavailable' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .send(AppMessage.PickedRecipient({ conversation, participant: reviewerId }))
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)
    .resolve(CreateParticipant, createdId)
    .resolve(SaveParticipantDraft, Component.noop)

  expect(story.model.participants.drafts[hostId]).toMatchObject({
    form: null,
    target: reviewerId,
    added: [{ id: createdId }],
  })
})
