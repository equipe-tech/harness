import { expect, test } from 'bun:test'

import { Result } from 'effect'

import { decodeAsk } from './ask-tool.ts'

test.each([
  [
    'a choice with one option',
    [{ question: 'Q?', type: 'single_choice', options: [{ label: 'A' }] }],
  ],
  [
    'options on a text question',
    [{ question: 'Q?', type: 'short_text', options: [{ label: 'A' }, { label: 'B' }] }],
  ],
  ['repeated option labels', [{ question: 'Q?', options: [{ label: 'A' }, { label: 'A' }] }]],
])('refuses %s', (_name, questions) => {
  expect(Result.isFailure(decodeAsk({ questions }))).toBe(true)
})
