import { expect, test } from 'bun:test'

import { AsyncResult } from 'effect/reactivity'
import { HtmlCommand } from 'effect/ui/html'
import { HtmlLocator } from 'effect/ui/html/testing'
import { Story } from 'effect/ui/testing'

import { participantScope } from './app-participant-watch.ts'
import { threadDetail } from './app-scene.test-utils.ts'
import { AppMessage } from './app-state.ts'
import { AppNoDeps } from './App.ts'
import { button } from './button-locator.fixture.ts'
import {
  conversationWorkspace,
  firstInput,
  host,
  hostId,
  participantScene,
  participantStory,
  participantView,
  received,
  reviewer,
  reviewerId,
  tester,
  testerId,
} from './participants.fixture.ts'
import { FocusComposer } from './workspace/composer-field.ts'
import { newParticipantForm } from './workspace/participants.ts'
import { RememberThread } from './workspace/remember-thread.ts'

const closedWhileLoading = () =>
  Story.start(AppNoDeps, { selected: hostId })
    .loaded('workspace', conversationWorkspace(reviewer, tester))
    .loaded('thread', threadDetail(host))
    .send(AppMessage.OpenedParticipants({ conversation: hostId, id: testerId }))
    .resolve(RememberThread, undefined)
    .resolve(HtmlCommand.Focus, { found: false })
    .send(AppMessage.ClosedWorkerPanel())

test('closing the dock before its opener exists returns focus to the message field', () => {
  closedWhileLoading()
    .resolve(HtmlCommand.Focus, { found: false })
    .resolve(HtmlCommand.WaitForPaint, undefined)
    .expectExact(FocusComposer)
})

test('a missing opener never moves focus into a thread picked since the dock closed', () => {
  closedWhileLoading()
    .keepPending(HtmlCommand.Focus)
    .send(AppMessage.PickedThread({ id: testerId }))
    .resolve(RememberThread, undefined)
    .resolve(HtmlCommand.Focus, { found: false })
    .expectNone()
})

const hidden = (draft: Parameters<typeof participantStory>[1]) =>
  participantStory(participantView(), draft)
    .send(AppMessage.ClosedWorkerPanel())
    .resolve(HtmlCommand.Focus, { found: true }).subscriptions

test('a hidden dock keeps following messages while a send is unsettled', () => {
  const sent = { participant: reviewerId, inputId: firstInput, text: 'Check the diff' }
  const roster = 'participant-view:"host",true'
  const messages = 'participant-view:"host",false'

  expect(hidden({})).toContain(roster)
  expect(hidden({ accepted: [sent] })).toContain(messages)

  expect(
    hidden({ outgoing: { ...sent, status: 'Failed', reason: 'Unavailable', unconfirmed: true } }),
  ).toContain(messages)
})

test('typing reuses the roster, and a new title or participant replaces it', () => {
  const story = participantStory()
  const listed = AsyncResult.success(conversationWorkspace(reviewer, tester))
  const renamed = conversationWorkspace({ ...reviewer, title: 'Auditor' }, tester)

  const roster = (workspace: Parameters<typeof participantScope>[1] = listed) =>
    participantScope(story.model, workspace, hostId)?.participants

  const before = roster()

  expect(before).toMatchObject([{ title: 'Reviewer' }])

  story.send(AppMessage.EditedParticipantText({ conversation: hostId, text: 'Check the diff' }))

  expect(roster()).toBe(before)
  expect(roster(AsyncResult.success(renamed))).toMatchObject([{ title: 'Auditor' }])

  story.send(received(participantView({ participants: [reviewerId, testerId] })))

  expect(roster()).toMatchObject([{ title: 'Reviewer' }, { title: 'Tester' }])
})

test('an open form says why it cannot add a participant once collaboration is off', () => {
  const form = { ...newParticipantForm(testerId, [], threadDetail(host)), title: 'Auditor' }
  const add = button('Add participant')

  participantScene(participantView(), { form }).expect(add).toBeEnabled()

  participantScene(participantView({ collaboration: false }), { form })
    .expect(add)
    .toBeDisabled()
    .expect(add)
    .toHaveAttribute('aria-description', /"Let agents work with other threads" is off/u)
    .expect(HtmlLocator.label('Participant name'))
    .toHaveValue('Auditor')
    .expect(button('Cancel'))
    .toBeEnabled()
})
