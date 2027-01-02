import { expect, test } from 'bun:test'

import { ThreadId } from '@harness/contracts/ids'
import { threadInputLength } from '@harness/contracts/workspace-rpc'

import { overflowsWithReply, withoutReply, withReply } from './reply-draft.ts'

const response = {
  thread: ThreadId.make('plan'),
  reply: 4,
  text: 'The  plan',
  start: 0,
  end: 8,
  prefix: '',
  suffix: '',
}

const lead = { start: 0, end: 8, target: { _tag: 'Reply' as const, response } }
const file = { _tag: 'File' as const, path: 'a.ts' }

test('the reply leads the sent text, moves the other mentions, and comes off again', () => {
  const message = {
    text: '    if @a.ts:\n        run()',
    mentions: [{ start: 7, end: 12, target: file }],
  }

  const sent = withReply(message, response)

  expect(sent).toEqual({
    text: 'The plan     if @a.ts:\n        run()',
    mentions: [lead, { start: 16, end: 21, target: file }],
  })

  expect(withoutReply(sent)).toEqual(message)
})

test('a message of images only carries the reply without a trailing space', () => {
  const sent = withReply({ text: '', mentions: [] }, response)

  expect(sent).toEqual({ text: 'The plan', mentions: [lead] })
  expect(withoutReply(sent)).toEqual({ text: '', mentions: [] })
})

test('a message that only fits without its reply is over the limit', () => {
  const longest = 'x'.repeat(threadInputLength - 9)

  expect(overflowsWithReply(longest, response)).toBe(false)
  expect(overflowsWithReply(`${longest}x`, response)).toBe(true)
  expect(overflowsWithReply('x'.repeat(threadInputLength), null)).toBe(false)
})
