import { expect, test } from 'bun:test'

import { Result } from 'effect'

import { askTool, decodeAsk } from './ask-tool.ts'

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

test('accepts a preview for each option without offering it to the model yet', () => {
  const decoded = decodeAsk({
    questions: [
      {
        question: 'Which blue?',
        preview_size: 'small',
        options: [{ label: 'Light', preview: '    light' }, { label: 'Deep' }],
      },
    ],
  })

  expect(Result.getOrThrow(decoded)).toEqual([
    {
      question: 'Which blue?',
      field: 'SingleChoice',
      previewSize: 'Small',
      options: [{ label: 'Light', preview: '    light' }, { label: 'Deep' }],
    },
  ])

  expect(JSON.stringify(askTool)).not.toContain('preview')
})

test('refuses previews that are too large together', () => {
  const preview = 'x'.repeat(16_000)
  const options = ['A', 'B', 'C', 'D', 'E'].map((label) => ({ label, preview }))

  expect(
    Result.isSuccess(decodeAsk({ questions: [{ question: 'Q?', options: options.slice(1) }] })),
  ).toBe(true)

  expect(Result.isFailure(decodeAsk({ questions: [{ question: 'Q?', options }] }))).toBe(true)
})
