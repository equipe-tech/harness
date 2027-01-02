import { expect, test } from 'bun:test'

import type { ChipText } from './chip-text.ts'
import { foundTrigger, nextTrigger, closedTrigger, withTriggerChip } from './composer-trigger.ts'

const unmarked = (text: string) => ({ text, mentions: [] }) satisfies ChipText<string>

const typed = (text: string) =>
  foundTrigger(unmarked(text), { start: text.length, end: text.length })

test.each([
  ['#', 0, ''],
  ['Compare #8737', 8, '8737'],
  ['Compare\n#fix-login', 8, 'fix-login'],
  ['Compare (#8737', 9, '8737'],
  ['请看，#', 3, ''],
  ['请看，#123，#456', 8, '456'],
] as const)('opens the pull requests after %j', (text, start, query) => {
  expect(typed(text)).toEqual({ character: '#', start, query })
})

test.each([
  '# Heading',
  '## ',
  '##',
  'https://example.com/#123',
  'color:#fff',
  'foo#123',
  '请看，#123，再看',
  '#12.',
  '€(#1',
])('stays closed after %j', (text) => {
  expect(typed(text)).toBeUndefined()
})

test('opens the pull requests after a file mention that is still open', () => {
  const file = unmarked('@src #')
  const open = nextTrigger(closedTrigger, unmarked('@src '), { start: 4, end: 4 })

  expect(nextTrigger(open, file, { start: 6, end: 6 }, unmarked('@src '))).toMatchObject({
    _tag: 'Open',
    character: '#',
  })
})

test('replaces the whole typed word and keeps the punctuation after it', () => {
  const text = unmarked('See (#1234) now')
  const trigger = nextTrigger(closedTrigger, text, { start: 8, end: 8 })

  if (trigger._tag !== 'Open') {
    throw new Error('The pull requests did not open')
  }

  expect(withTriggerChip(text, trigger, { label: '#12', target: 'chip' })).toEqual({
    text: 'See (#12 ) now',
    mentions: [{ start: 5, end: 8, target: 'chip' }],
  })
})
