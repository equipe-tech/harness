import { expect, test } from 'bun:test'

import { decodedChips, encodedChips } from './chip-clipboard.ts'
import type { MessageDraft } from './message-draft.ts'
import { match } from './pull-request-match.test-utils.ts'
import { pullRequestMention } from './pull-request-mentions.ts'
import { copiedMessage, pastedMessage } from './reference-text.ts'

const { target } = pullRequestMention(match(42, { title: 'Limit the quota' }))

const message: MessageDraft = { text: 'See #42 now', mentions: [{ start: 4, end: 7, target }] }

const copied = copiedMessage(message.text, message.mentions)

const pasted = (text: string, encoded = encodedChips(copied) ?? '') =>
  pastedMessage(text, undefined, undefined, decodedChips(encoded, text))

test('copies a pull request as its address and pastes it back as the same chip', () => {
  expect(copied.text).toBe('See https://github.com/acme/widgets/pull/42 now')
  expect(pasted(copied.text)).toEqual(message)
})

test('pastes text when the copied chips belong to other text, other addresses or code', () => {
  const forged = JSON.stringify({ text: 'See #42', mentions: [{ start: 4, end: 7, target }] })
  const code = copiedMessage('`#42`', [{ start: 1, end: 4, target }])

  expect(pasted('Something else')).toEqual({ text: 'Something else', mentions: [] })
  expect(pasted('See #42', forged)).toEqual({ text: 'See #42', mentions: [] })
  expect(pasted(copied.text, 'not json').mentions).toEqual([])
  expect(pasted(code.text, encodedChips(code)).mentions).toEqual([])
})
