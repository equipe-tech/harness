import { expect, test } from 'bun:test'

import { InputId, ThreadId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  conversationWorkspace,
  directedMessage,
  firstInput,
  host,
  hostId,
  participantScene,
  participantStory,
  participantView,
  received,
  restoredStory,
  reviewer,
  reviewerId,
  tester,
  testerId,
} from './participants.fixture.ts'
import { ParticipantsHeading } from './workspace/components/ParticipantPanel.ts'
import {
  CreateParticipant,
  DirectParticipant,
  ShareAnswer,
} from './workspace/participant-commands.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveParticipantDraft } from './workspace/saved-participant-drafts.ts'
import { shownParticipants } from './workspace/worker-panel.ts'

const conversation = hostId
const next = InputId.make('input-2')
const edit = (text: string) => AppMessage.EditedParticipantText({ conversation, text })

const submit = (inputId = firstInput) =>
  AppMessage.SubmittedParticipantMessage({ conversation, inputId })

const draftOf = (story: ReturnType<typeof participantStory>) =>
  story.model.participants.drafts[hostId]

const sending = () =>
  participantStory()
    .send(edit('Check the diff'))
    .send(submit())
    .resolve(SaveParticipantDraft, Component.noop)

test('a message leaves for its chosen participant only after the browser keeps it', () => {
  const story = participantStory(participantView({ participants: [reviewerId, testerId] }))
    .send(edit('Run the tests'))
    .send(submit())
    .expectNone()
    .send(AppMessage.PickedRecipient({ conversation, participant: testerId }))
    .resolve(HtmlCommand.Focus, { found: true })
    .send(submit())
    .expectExact(SaveParticipantDraft)
    .resolve(SaveParticipantDraft, Component.noop)
    .expectExact(DirectParticipant)

  expect(story.pending.at(-1)?.command.args).toEqual({
    conversation: 'host',
    participant: testerId,
    inputId: 'input-1',
    text: 'Run the tests',
  })
})

test('the receipt and the live message settle one send in either order', () => {
  const live = participantView({ messages: [directedMessage()] })

  const receiptFirst = sending().resolve(DirectParticipant, firstInput)

  expect(draftOf(receiptFirst)).toMatchObject({
    outgoing: null,
    accepted: [{ participant: reviewerId, inputId: 'input-1', text: 'Check the diff' }],
  })

  receiptFirst.resolve(SaveParticipantDraft, Component.noop).send(received(live))

  const eventFirst = sending()
    .keepPending(DirectParticipant)
    .send(received(live))
    .resolve(SaveParticipantDraft, Component.noop)
    .resolve(DirectParticipant, firstInput)

  for (const story of [receiptFirst, eventFirst]) {
    expect(draftOf(story)).toMatchObject({ outgoing: null, accepted: [], text: '' })
  }
})

test('an unconfirmed message retries under the same id and never becomes a new one', () => {
  const story = sending()
    .fail(DirectParticipant, new WorkspaceError({ reason: 'Unavailable' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .send(edit('Another question'))
    .send(submit(next))
    .send(AppMessage.ReopenedParticipantMessage({ conversation, inputId: firstInput }))
    .expectNone()
    .send(AppMessage.RetriedParticipantMessage({ conversation, inputId: firstInput }))

  expect(story.pending.at(-1)?.command.args).toMatchObject({
    inputId: 'input-1',
    text: 'Check the diff',
  })

  story.resolve(DirectParticipant, firstInput).resolve(SaveParticipantDraft, Component.noop)

  expect(draftOf(story)?.text).toBe('Another question')
})

test('a refused message returns to the field with its recipient and keeps newer text', () => {
  const story = sending()
    .fail(DirectParticipant, new WorkspaceError({ reason: 'Busy' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .send(edit('Newer text'))
    .send(AppMessage.ReopenedParticipantMessage({ conversation, inputId: firstInput }))
    .resolve(HtmlCommand.Focus, { found: true })
    .resolve(SaveParticipantDraft, Component.noop)

  expect(draftOf(story)).toMatchObject({
    text: 'Check the diff\n\nNewer text',
    target: reviewerId,
    outgoing: null,
  })
})

test('a participant that is occupied, asks or has a reference in its text receives nothing', () => {
  for (const [thread, text] of [
    [{ ...reviewer, status: 'Running' }, 'Next'],
    [{ ...reviewer, status: 'Waiting' }, 'Next'],
    [reviewer, 'See [[thread:other]]'],
  ] as const) {
    participantStory(participantView(), { text }, [thread]).send(submit()).expectNone()
  }

  participantStory(participantView({ collaboration: false }), { text: 'Next' })
    .send(submit())
    .expectNone()
})

test('adding retries one creation under its key and selects the participant that the server names', () => {
  const created = ThreadId.make('thread-from-the-server')

  const story = participantStory(participantView({ participants: [] }))
    .send(AppMessage.OpenedParticipantForm({ conversation, id: reviewerId }))
    .send(AppMessage.EditedParticipantTitle({ conversation, title: '  Reviewer ' }))
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)

  const request = {
    conversation: 'host',
    id: reviewerId,
    title: 'Reviewer',
    model: 'gpt-6.2-sol',
    thinking: 'medium',
    speed: 'standard',
  }

  expect(story.pending.map(({ command }) => command.args)).toEqual([request])

  story
    .fail(CreateParticipant, new WorkspaceError({ reason: 'Unavailable' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .send(AppMessage.EditedParticipantTitle({ conversation, title: 'Changed' }))
    .send(AppMessage.SubmittedParticipant({ conversation }))
    .resolve(SaveParticipantDraft, Component.noop)

  expect(story.pending.map(({ command }) => command.args)).toEqual([request])

  story.resolve(CreateParticipant, created).resolve(SaveParticipantDraft, Component.noop)

  expect(draftOf(story)).toMatchObject({
    form: null,
    target: created,
    added: [{ id: created, title: 'Reviewer' }],
  })

  story.send(edit('Check the diff')).send(submit()).resolve(SaveParticipantDraft, Component.noop)

  expect(story.pending.map(({ command }) => command.args)).toEqual([
    { conversation: 'host', participant: created, inputId: 'input-1', text: 'Check the diff' },
  ])
})

const opened = (collaboration: boolean) =>
  participantStory(participantView({ participants: [], collaboration }))
    .send(AppMessage.OpenedParticipants({ conversation, id: reviewerId }))
    .resolve(RememberThread, undefined)

test('opening an empty conversation focuses the heading unless the form takes the focus', () => {
  const form = opened(true).expectNone()

  expect(draftOf(form)?.form?.id).toBe(reviewerId)

  const heading = opened(false).expectExact(HtmlCommand.Focus)

  expect(heading.pending[0]?.command.args).toMatchObject({ ref: ParticipantsHeading })
  expect(draftOf(heading)?.form).toBeNull()

  participantScene(participantView({ participants: [], collaboration: false }))
    .expect(HtmlLocator.role('heading', { name: 'Participants' }))
    .toHaveAttribute('tabindex', '-1')
})

test('adding from the thread that opened by default never moves the user to the new one', () => {
  const story = Story.start(AppNoDeps, { selected: null })
    .loaded('workspace', conversationWorkspace())
    .loaded('thread', threadDetail(host))
    .send(received(participantView({ participants: [] })))
    .send(AppMessage.OpenedParticipants({ conversation, id: reviewerId }))
    .resolve(RememberThread, undefined)
    .loaded('workspace', { threads: [reviewer, host], preview: false })
    .expectNone()

  expect(story.model.selected).toBe(hostId)
})

test('a reload during a send offers the same message again', () => {
  const story = restoredStory({
    conversation,
    text: 'Draft',
    target: reviewerId,
    form: null,
    outgoing: {
      participant: reviewerId,
      inputId: firstInput,
      text: 'Check the diff',
      status: 'Sending',
      reason: null,
      unconfirmed: false,
    },
  })
    .send(received(participantView()))
    .send(AppMessage.RetriedParticipantMessage({ conversation, inputId: firstInput }))
    .expectExact(DirectParticipant)

  expect(story.pending.at(-1)?.command.args).toMatchObject({ inputId: 'input-1' })
  expect(draftOf(story)?.text).toBe('Draft')
})

test('opening a participant and returning keeps the panel, draft and recipient', () => {
  const story = participantStory(participantView({ participants: [reviewerId, testerId] }), {
    text: 'Half written',
    target: testerId,
  })
    .send(AppMessage.PickedThread({ id: testerId }))
    .resolve(RememberThread, undefined)

  expect(story.model.selected).toBe(testerId)
  expect(shownParticipants(story.model.workerPanel)).toBeNull()

  story
    .loaded('thread', threadDetail(tester))
    .send(received(participantView({ conversation: testerId, participants: [], origin: hostId })))
    .send(AppMessage.PickedThread({ id: hostId }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(host))

  expect(shownParticipants(story.model.workerPanel)).toBe(hostId)
  expect(draftOf(story)).toMatchObject({ text: 'Half written', target: testerId })
})

test('the panel shows who was asked, what came back and what still needs attention', () => {
  participantScene(
    participantView({
      participants: [reviewerId, testerId],
      messages: [
        directedMessage({ state: 'Completed', answer: 'The diff is correct.' }),
        directedMessage({ participant: testerId, inputId: next, text: 'Test it', state: 'Failed' }),
      ],
    }),
    { target: testerId },
    [reviewer, { ...tester, status: 'Waiting' }],
  )
    .expect(HtmlLocator.role('region', { name: 'Messages with participants' }))
    .toHaveText(/You to Reviewer.*Check the diff.*The diff is correct\..*You to Tester.*Failed/su)
    .expect(button('Send to Tester'))
    .toBeDisabled()
    .expect(button('Open thread'))
    .toExist()
})

test('an answer is shared once, and a retry names the same answer', () => {
  const message = AppMessage.RequestedAnswerShare({
    conversation,
    participant: reviewerId,
    inputId: firstInput,
  })

  const answered = participantView({
    messages: [directedMessage({ state: 'Completed', answer: 'The diff is correct.' })],
  })

  const request = { conversation: 'host', participant: reviewerId, inputId: 'input-1' }

  const story = participantStory(answered)
    .send(message)
    .keepPending(ShareAnswer)
    .send(message)
    .fail(ShareAnswer, new WorkspaceError({ reason: 'Unavailable' }))
    .expectNone()
    .send(message)

  expect(story.pending.map(({ command }) => command.args)).toEqual([request])

  story.resolve(ShareAnswer, Component.noop).send(message).expectNone()
})

test('only a finished answer can be shared, and only while collaboration is on', () => {
  const share = AppMessage.RequestedAnswerShare({
    conversation,
    participant: reviewerId,
    inputId: firstInput,
  })

  const finished = directedMessage({ state: 'Completed', answer: 'The diff is correct.' })

  for (const view of [
    participantView({ messages: [directedMessage({ state: 'TakenOver' })] }),
    participantView({ messages: [directedMessage({ state: 'Completed' })] }),
    participantView({ messages: [{ ...finished, participant: testerId }] }),
    participantView({ messages: [finished], collaboration: false }),
    participantView({ messages: [finished], reconnecting: true }),
  ]) {
    participantStory(view).send(share).expectNone()
  }
})

test('the participants button waits for the thread, so nothing shifts under the pointer', () => {
  const scene = HtmlScene.start(AppNoDeps, { selected: hostId }).given(
    (model) => ({
      ...model,
      participants: {
        ...model.participants,
        watched: { conversation: hostId, view: participantView({ participants: [] }) },
      },
    }),
    { workspace: conversationWorkspace() },
  )

  scene.expect(button('Add participant')).toBeAbsent()

  participantScene(participantView({ participants: [] }))
    .expect(button('Add participant'))
    .toExist()
})

test('a participant thread names the conversation it came from', () => {
  participantScene(participantView({ participants: [], origin: testerId }))
    .expect(button('Back to Tester'))
    .toExist()
})
