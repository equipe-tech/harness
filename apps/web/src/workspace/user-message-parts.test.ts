import { expect, test } from 'bun:test'

import type { Mention } from '@harness/contracts/mention'

import { userMessageParts } from './user-message-parts.ts'

const rendered = (text: string, mentions: ReadonlyArray<Mention> = []) => {
  const parts = [...userMessageParts(text, mentions)]

  return {
    text: parts
      .map((part) => (typeof part === 'string' ? part : 'url' in part ? part.url : part.label))
      .join(''),
    interactive: parts.filter((part) => typeof part !== 'string'),
  }
}

test('preserves inline code around a recorded mention at its original UTF-16 offsets', () => {
  const text = '😀 ``#1 ` @file owner/repo#2`` #3'
  const mention = { start: 10, end: 15, target: { _tag: 'File' as const, path: 'file' } }

  expect(rendered(text, [mention])).toEqual({
    text,
    interactive: [
      { mention, label: '@file' },
      { _tag: 'Reference', label: '#3', reference: { _tag: 'Item', number: 3 } },
    ],
  })
})

test('protects fenced code through its matching closer or the end of the message', () => {
  const text = '   ````ts\r\nowner/repo#1\r\n```\r\n@octo\r\n````\r\n#2\n~~~\n#3'

  expect(rendered(text)).toEqual({
    text,
    interactive: [{ _tag: 'Reference', label: '#2', reference: { _tag: 'Item', number: 2 } }],
  })
})
