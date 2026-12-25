import { expect, test } from 'bun:test'

import { request, user } from './provider-claude.fixture.ts'
import { acknowledge, planRequest } from './session-plan.ts'

test('continues an equal rebuilt prefix only while its content matches', () => {
  const session = acknowledge(request([user('first')]), 'launch', [], new Set())
  const rebuilt = { text: 'first', _tag: 'UserMessage' as const, mentions: [], attachments: [] }
  const followUp = request([rebuilt, user('next')])

  expect(planRequest(session, followUp, 'launch')).toMatchObject({
    _tag: 'Continue',
    input: { _tag: 'User', messages: [{ _tag: 'UserMessage', text: 'next' }] },
  })

  rebuilt.text = 'edited'

  expect(planRequest(session, followUp, 'launch')).toEqual({ _tag: 'Fresh' })
})

test('continues with an evidence note next to a user message and replays after a saved preference changes', () => {
  const first = { _tag: 'RunNote', text: 'Use Portuguese', memory: true } as const
  const history = [first, user('hello')]
  const session = acknowledge(request(history), 'launch', [], new Set())
  const note = { ...first, text: 'Earlier decision' }

  expect(
    planRequest(session, request([...history, note, user('continue')]), 'launch'),
  ).toMatchObject({
    _tag: 'Continue',
    input: { _tag: 'User', messages: [user('RUN NOTE: Earlier decision'), user('continue')] },
  })

  expect(
    planRequest(
      session,
      request([{ ...first, text: 'Use Italian' }, user('hello'), user('continue')]),
      'launch',
    ),
  ).toEqual({ _tag: 'Fresh' })
})

test('continues the live process with a run note alone', () => {
  const history = [user('hello')]
  const session = acknowledge(request(history), 'launch', [], new Set())
  const note = { _tag: 'RunNote', text: 'Background work finished.' } as const

  expect(planRequest(session, request([...history, note]), 'launch')).toMatchObject({
    _tag: 'Continue',
    input: { _tag: 'User', messages: [user('RUN NOTE: Background work finished.')] },
  })

  expect(planRequest(session, request(history), 'launch')).toEqual({ _tag: 'Fresh' })
})
