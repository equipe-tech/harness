import { test } from 'bun:test'

import { Schema } from 'effect'
import { Html } from 'effect/ui/html'
import { HtmlLocator, HtmlScene } from 'effect/ui/html/testing'

import { AppMessage } from '../../app-state.ts'
import { button } from '../../button-locator.fixture.ts'
import {
  directedMessage,
  firstInput,
  host,
  hostId,
  participantView,
  reviewer,
  reviewerId,
} from '../../participants.fixture.ts'
import { blankParticipantDraft, shareKey } from '../participants.ts'
import type { AnswerShare } from '../participants.ts'
import { participantLog } from './ParticipantLog.ts'

const shared = button('Shared with Ship exports')

const listedAsShared = (shares: Readonly<Record<string, AnswerShare>>) =>
  Html.component({
    name: 'ParticipantLogScene',
    model: Schema.Struct({}),
    message: AppMessage,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) =>
      h.main.children(
        participantLog(h, {
          conversation: hostId,
          title: host.title,
          view: participantView({
            messages: [
              directedMessage({ state: 'Completed', answer: 'The diff is correct.', shared: true }),
            ],
          }),
          draft: blankParticipantDraft,
          shares,
          participants: [{ id: reviewerId, title: reviewer.title, summary: reviewer }],
          live: true,
        }),
      ),
  })

test('an answer that the server lists as shared stays shared after a reload', () => {
  HtmlScene.start(listedAsShared({}), {})
    .expect(shared)
    .toHaveAttribute('aria-disabled', 'true')
    .click(shared)
    .expectIgnored()
})

test('the server settles a share that the browser could not confirm', () => {
  const key = shareKey(hostId, { participant: reviewerId, inputId: firstInput })

  HtmlScene.start(listedAsShared({ [key]: { status: 'Failed', reason: 'Unavailable' } }), {})
    .expect(shared)
    .toExist()
    .expect(HtmlLocator.role('alert'))
    .toBeAbsent()
})
