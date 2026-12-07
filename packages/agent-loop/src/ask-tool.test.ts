import { expect, test } from 'bun:test'

import { Result } from 'effect'

import { decodeAsk } from './ask-tool.ts'

test('turns each question type into a question with its options', () => {
  const decoded = decodeAsk({
    questions: [
      { header: 'Source', question: 'Where?', options: [{ label: 'Here' }, { label: 'There' }] },
      { question: 'Which?', type: 'multiple_choice', options: [{ label: 'A' }, { label: 'B' }] },
      { question: 'Ready?', type: 'yes_no' },
      { question: 'Notes?', type: 'long_text' },
    ],
  })

  expect(Result.isSuccess(decoded) && decoded.success).toEqual([
    {
      header: 'Source',
      question: 'Where?',
      field: 'SingleChoice',
      options: [{ label: 'Here' }, { label: 'There' }],
    },
    { question: 'Which?', field: 'MultipleChoice', options: [{ label: 'A' }, { label: 'B' }] },
    { question: 'Ready?', field: 'YesNo', options: [{ label: 'Yes' }, { label: 'No' }] },
    { question: 'Notes?', field: 'LongText', options: [] },
  ])
})

test('asks for a short text when a question has no type and no options', () => {
  const decoded = decodeAsk({ questions: [{ question: 'Name?' }] })

  expect(Result.isSuccess(decoded) && decoded.success).toEqual([
    { question: 'Name?', field: 'ShortText', options: [] },
  ])
})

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
  ['more than four questions', Array.from({ length: 5 }, () => ({ question: 'Q?' }))],
  ['no question', []],
])('refuses %s', (_name, questions) => {
  expect(Result.isFailure(decodeAsk({ questions }))).toBe(true)
})
