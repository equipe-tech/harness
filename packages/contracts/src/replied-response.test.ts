import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { ThreadId } from './ids.ts'
import { mentionsFit, SubmittedMention } from './mention.ts'

const response = {
  thread: ThreadId.make('plan'),
  reply: 4,
  text: 'Done',
  start: 0,
  end: 4,
  prefix: '',
  suffix: '',
}

const replyAt = (start: number): SubmittedMention => ({
  start,
  end: start + 4,
  target: { _tag: 'Reply', response },
})

test('one reply fits, and only when it leads the message', () => {
  expect(mentionsFit('Done why?', [replyAt(0)], [])).toBe(true)
  expect(mentionsFit('Why Done', [replyAt(4)], [])).toBe(false)
  expect(mentionsFit('Done Done', [replyAt(0), replyAt(5)], [])).toBe(false)
})

test.each<[string, object, 'Some' | 'None']>([
  ['an opening of 300 characters', { text: 'x'.repeat(300), end: 300 }, 'Some'],
  ['a longer text', { text: 'x'.repeat(301), end: 301 }, 'None'],
  ['a comment', { comment: 'why?' }, 'None'],
])('a reply with %s decodes: %#', (_name, change, result) => {
  const decoded = Schema.decodeUnknownOption(SubmittedMention)({
    start: 0,
    end: 4,
    target: { _tag: 'Reply', response: { ...response, ...change } },
  })

  expect(decoded._tag).toBe(result)
})
