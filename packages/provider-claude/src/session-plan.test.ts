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
