import { expect, test } from 'bun:test'

import { Result } from 'effect'

import { stubModel } from './agent-loop.fixture.ts'
import { decodeAsk } from './ask-tool.ts'
import { codeModeCatalog } from './code-mode-tools.ts'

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
  ['a replacement without a decision', [{ question: 'Q?', replaces: 3 }]],
  ['a false decision marker', [{ question: 'Q?', decision: false }]],
  ['a zero replacement', [{ question: 'Q?', decision: true, replaces: 0 }]],
  ['a fractional replacement', [{ question: 'Q?', decision: true, replaces: 1.5 }]],
  [
    'model-supplied consent',
    [
      {
        question: 'Q?',
        decision: true,
        saveDecision: { project: 'project', version: '1', choice: 'Q? Yes', replaces: null },
      },
    ],
  ],
])('refuses %s', (_name, questions) => {
  expect(Result.isFailure(decodeAsk({ questions }, true))).toBe(true)
})

test('keeps the coordinator decision marker and its replacement target', () => {
  const questions = [
    { question: 'Which format?', decision: true },
    { question: 'Which color?', decision: true, replaces: 3 },
  ]

  expect(Result.getOrThrow(decodeAsk({ questions }, true))).toEqual([
    { question: 'Which format?', field: 'ShortText', options: [], decision: true },
    { question: 'Which color?', field: 'ShortText', options: [], decision: true, replaces: 3 },
  ])
})

test('keeps the preview of each option exactly as the model wrote it', () => {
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
})

test('offers previews to a coordinator and not to a worker', () => {
  const { coordinator, worker } = codeModeCatalog([], [stubModel])

  const asks = [coordinator, worker].map((tools) =>
    JSON.stringify(tools.find(({ name }) => name === 'ask')),
  )

  expect(asks[0]).toContain('preview_size')
  expect(asks[1]).toContain('options')
  expect(asks[1]).not.toContain('preview')
})

test('offers decision metadata only in the coordinator ask schema', () => {
  const { coordinator, worker } = codeModeCatalog([], [stubModel])

  const [coordinatorSchema, workerSchema] = [coordinator, worker].map((tools) =>
    JSON.stringify(tools.find(({ name }) => name === 'ask')?.inputSchema),
  )

  expect(coordinatorSchema).toContain('"decision":')
  expect(coordinatorSchema).toContain('"replaces":')
  expect(workerSchema).not.toContain('"decision":')
  expect(workerSchema).not.toContain('"replaces":')
})

test('refuses previews that are too large together', () => {
  const preview = 'x'.repeat(16_000)
  const options = ['A', 'B', 'C', 'D', 'E'].map((label) => ({ label, preview }))

  expect(
    Result.isSuccess(decodeAsk({ questions: [{ question: 'Q?', options: options.slice(1) }] })),
  ).toBe(true)

  expect(Result.isFailure(decodeAsk({ questions: [{ question: 'Q?', options }] }))).toBe(true)
})
