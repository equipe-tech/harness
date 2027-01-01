import { expect, test } from 'bun:test'

import { InputId } from '@harness/contracts/ids'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Component } from 'effect/ui'
import { HtmlCommand } from 'effect/ui/html'

import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import {
  directedMessage,
  firstInput,
  host,
  hostId,
  participantStory,
  participantView,
  received,
  restoredStory,
  reviewerId,
  tester,
  testerId,
} from './participants.fixture.ts'
import { DirectParticipant } from './workspace/participant-commands.ts'
import { RememberThread } from './workspace/remember-thread.ts'
import { SaveParticipantDraft } from './workspace/saved-participant-drafts.ts'

const conversation = hostId

const later = Array.from({ length: 50 }, (_, index) =>
  directedMessage({ inputId: InputId.make(`later-${index}`), state: 'Completed' }),
)

const window = participantView({ messages: later })
const restarted = AppMessage.StartedParticipantWatch()

const submit = (inputId: InputId) =>
  AppMessage.SubmittedParticipantMessage({ conversation, inputId })

const delivering = (view = participantView()) =>
  participantStory(view, { text: 'Check the diff' })
    .send(submit(firstInput))
    .resolve(SaveParticipantDraft, Component.noop)
    .keepPending(DirectParticipant)

const receiptsOf = (story: ReturnType<typeof participantStory>) =>
  story.model.participants.drafts[hostId]?.accepted.map(({ inputId }) => String(inputId))

const unconfirmed = {
  participant: reviewerId,
  inputId: firstInput,
  text: 'Check the diff',
  status: 'Failed',
  reason: 'Unavailable',
  unconfirmed: true,
} as const

test('a receipt whose message left the latest exchanges stops blocking the next message', () => {
  const away = delivering()
    .send(restarted)
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)

  expect(receiptsOf(away)).toEqual(['input-1'])

  const back = away.send(received(window)).resolve(SaveParticipantDraft, Component.noop)

  const late = delivering()
    .send(restarted)
    .send(received(window))
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)

  const retried = restoredStory({
    conversation,
    text: '',
    target: reviewerId,
    form: null,
    outgoing: unconfirmed,
  })
    .send(received(window))
    .send(AppMessage.RetriedParticipantMessage({ conversation, inputId: firstInput }))
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)

  for (const story of [back, late, retried]) {
    expect(receiptsOf(story)).toEqual([])

    story
      .send(AppMessage.EditedParticipantText({ conversation, text: 'Next' }))
      .send(submit(InputId.make('input-2')))
      .expectExact(SaveParticipantDraft)
  }
})

test('a receipt waits for its live message until a complete new view proves that it is gone', () => {
  const sent = delivering(window)
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)
    .send(received(participantView({ messages: later, collaboration: false })))
    .expectNone()

  expect(receiptsOf(sent)).toEqual(['input-1'])

  const offline = sent
    .send(received({ ...window, reconnecting: true }))
    .send(received(participantView()))
    .expectNone()

  expect(receiptsOf(offline)).toEqual(['input-1'])

  offline
    .send(AppMessage.EditedParticipantText({ conversation, text: 'Next' }))
    .send(submit(InputId.make('input-2')))
    .expectNone()
    .send(received(window))
    .resolve(SaveParticipantDraft, Component.noop)

  expect(receiptsOf(offline)).toEqual([])
})

test('a view never confirms a message that has no receipt', () => {
  const story = delivering().send(restarted).send(received(window)).keepPending(DirectParticipant)

  expect(story.model.participants.drafts[hostId]?.outgoing).toMatchObject({
    inputId: 'input-1',
    status: 'Sending',
  })
})

test('a receipt for a participant that left the conversation does not stay queued', () => {
  const story = delivering()
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)
    .send(received(participantView({ participants: [testerId] })))
    .resolve(SaveParticipantDraft, Component.noop)

  expect(receiptsOf(story)).toEqual([])
})

test('a message to a participant that the view does not list yet keeps its receipt', () => {
  const story = participantStory(participantView({ participants: [testerId] }), {
    text: 'Check the diff',
    target: reviewerId,
    added: [{ id: reviewerId, title: 'Reviewer' }],
  })
    .send(submit(firstInput))
    .resolve(SaveParticipantDraft, Component.noop)
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)
    .send(received(participantView({ participants: [testerId], collaboration: false })))
    .expectNone()

  expect(receiptsOf(story)).toEqual(['input-1'])
})

test('a message waits until the messages of its recipient have loaded', () => {
  const story = participantStory(participantView({ rosterOnly: true }), { text: 'Check the diff' })
    .send(submit(firstInput))
    .expectNone()

  expect(story.model.participants.drafts[hostId]).toMatchObject({
    text: 'Check the diff',
    outgoing: null,
  })

  story
    .send(
      received(
        participantView({
          messages: [directedMessage({ inputId: InputId.make('queued'), state: 'Queued' })],
        }),
      ),
    )
    .send(submit(firstInput))
    .expectNone()
    .send(received(participantView()))
    .send(submit(firstInput))
    .expectExact(SaveParticipantDraft)
})

test('a message that leaves after the connection dropped never waits for the old view', () => {
  const story = participantStory(participantView(), { text: 'Check the diff' })
    .send(submit(firstInput))
    .keepPending(SaveParticipantDraft)
    .send(received(participantView({ reconnecting: true })))
    .resolve(SaveParticipantDraft, Component.noop)
    .keepPending(DirectParticipant)
    .send(received(window))
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)

  expect(receiptsOf(story)).toEqual([])
})

test('the message watch outlives a closed dock and a visit elsewhere until the receipt settles', () => {
  const following = 'participant-view:"host",false'

  const closed = delivering()
    .send(AppMessage.ClosedWorkerPanel())
    .resolve(HtmlCommand.Focus, { found: true })
    .keepPending(DirectParticipant)

  expect(closed.subscriptions).toContain(following)

  const away = closed
    .send(AppMessage.PickedThread({ id: testerId }))
    .resolve(RememberThread, undefined)

  expect(away.subscriptions).not.toContain(following)
  expect(away.subscriptions).not.toContain('participants:"host"')

  away
    .loaded('thread', threadDetail(tester))
    .send(restarted)
    .send(received(participantView({ conversation: testerId, participants: [] })))
    .resolve(DirectParticipant, firstInput)
    .resolve(SaveParticipantDraft, Component.noop)
    .send(AppMessage.PickedThread({ id: hostId }))
    .resolve(RememberThread, undefined)
    .loaded('thread', threadDetail(host))
    .send(restarted)

  expect(receiptsOf(away)).toEqual(['input-1'])
  expect(away.subscriptions).toContain(following)
  expect(away.subscriptions).toContain('participants:"host"')

  away.send(received(window)).resolve(SaveParticipantDraft, Component.noop)

  expect(receiptsOf(away)).toEqual([])
  expect(away.subscriptions).not.toContain(following)
  expect(away.subscriptions).toContain('participant-view:"host",true')
})

const sendTo = (
  story: ReturnType<typeof participantStory>,
  participant: typeof reviewerId,
  inputId: InputId,
) =>
  story
    .send(AppMessage.PickedRecipient({ conversation, participant }))
    .resolve(HtmlCommand.Focus, { found: true })
    .send(AppMessage.EditedParticipantText({ conversation, text: 'Check the diff' }))
    .send(submit(inputId))
    .resolve(SaveParticipantDraft, Component.noop)

test('a long live conversation remembers only the sends that still wait for their message', () => {
  const story = participantStory()

  for (const { inputId } of later) {
    sendTo(story, reviewerId, inputId)
      .resolve(DirectParticipant, inputId)
      .resolve(SaveParticipantDraft, Component.noop)
      .send(
        received(participantView({ messages: [directedMessage({ inputId, state: 'Completed' })] })),
      )
      .resolve(SaveParticipantDraft, Component.noop)
  }

  const refused = InputId.make('refused')

  sendTo(story, reviewerId, refused)
    .fail(DirectParticipant, new WorkspaceError({ reason: 'Busy' }))
    .resolve(SaveParticipantDraft, Component.noop)
    .send(AppMessage.ReopenedParticipantMessage({ conversation, inputId: refused }))
    .resolve(HtmlCommand.Focus, { found: true })
    .resolve(SaveParticipantDraft, Component.noop)

  sendTo(story, reviewerId, firstInput).keepPending(DirectParticipant)

  expect(story.model.participants.echoes).toEqual([firstInput])
})

test('a send to another participant keeps the earlier receipt waiting for its message', () => {
  const both = { ...window, participants: [reviewerId, testerId] }
  const second = InputId.make('input-2')
  const story = participantStory(both)

  for (const [participant, inputId] of [
    [reviewerId, firstInput],
    [testerId, second],
  ] as const) {
    sendTo(story, participant, inputId)
      .resolve(DirectParticipant, inputId)
      .resolve(SaveParticipantDraft, Component.noop)
  }

  story.send(received({ ...both, collaboration: false })).expectNone()

  expect(receiptsOf(story)).toEqual(['input-1', 'input-2'])
})
