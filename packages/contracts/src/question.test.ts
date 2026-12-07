import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { fitsQuestions, replyText } from './question.ts'
import type { Question, QuestionReply } from './question.ts'
import { StoredThreadEventData } from './thread-event.ts'

const payload = Schema.fromJsonString(StoredThreadEventData)

test('reads a saved single question as a form with one question', () => {
  const saved = JSON.stringify({
    _tag: 'QuestionAsked',
    runId: 'run',
    toolCallId: 'ask',
    question: 'Which color?',
    options: ['blue', 'green'],
  })

  expect(Schema.decodeUnknownSync(payload)(saved)).toEqual<unknown>({
    _tag: 'QuestionAsked',
    runId: 'run',
    toolCallId: 'ask',
    questions: [
      {
        question: 'Which color?',
        field: 'SingleChoice',
        options: [{ label: 'blue' }, { label: 'green' }],
      },
    ],
  })
})

test('saves a question form in its own shape', () => {
  const event = {
    _tag: 'TaskAsked',
    runId: 'run',
    toolCallId: 'task',
    questions: [
      { header: 'Scope', question: 'Which scope?', field: 'LongText', options: [] },
      { question: 'Ready?', field: 'YesNo', options: [{ label: 'Yes' }, { label: 'No' }] },
    ],
  }

  const saved = Schema.encodeUnknownSync(payload)(
    Schema.decodeUnknownSync(payload)(JSON.stringify(event)),
  )

  expect(JSON.parse(saved)).toEqual(event)
})

const form: ReadonlyArray<Question> = [
  {
    question: 'Which color?',
    field: 'SingleChoice',
    options: [{ label: 'blue' }, { label: 'green' }],
  },
  {
    question: 'Which sizes?',
    field: 'MultipleChoice',
    options: [{ label: 'S' }, { label: 'M' }],
  },
  { question: 'Ready?', field: 'YesNo', options: [{ label: 'Yes' }, { label: 'No' }] },
  { question: 'Name?', field: 'ShortText', options: [] },
]

const answered = (...answers: Extract<QuestionReply, { _tag: 'Answered' }>['answers']) =>
  ({ _tag: 'Answered', answers }) as const

test.each([
  ['a dismissal', { _tag: 'Dismissed' } as const, true],
  [
    'one choice per question with a skipped name',
    answered({ choices: ['green'] }, { choices: ['S', 'M'] }, { choices: ['No'] }, { choices: [] }),
    true,
  ],
  [
    'own text in place of a single choice',
    answered({ choices: [], text: 'teal' }, { choices: [] }, { choices: [] }, { choices: [] }),
    true,
  ],
  [
    'no answer at all',
    answered({ choices: [] }, { choices: [] }, { choices: [] }, { choices: [] }),
    false,
  ],
  [
    'two choices for a single choice',
    answered({ choices: ['blue', 'green'] }, { choices: [] }, { choices: [] }, { choices: [] }),
    false,
  ],
  [
    'a choice with own text for a single choice',
    answered(
      { choices: ['blue'], text: 'teal' },
      { choices: [] },
      { choices: [] },
      { choices: [] },
    ),
    false,
  ],
  [
    'own text for a yes or no question',
    answered({ choices: [] }, { choices: [] }, { choices: [], text: 'Maybe' }, { choices: [] }),
    false,
  ],
  [
    'an unknown option',
    answered({ choices: ['red'] }, { choices: [] }, { choices: [] }, { choices: [] }),
    false,
  ],
  [
    'a choice for a text question',
    answered({ choices: [] }, { choices: [] }, { choices: [] }, { choices: ['Ana'] }),
    false,
  ],
  ['fewer answers than questions', answered({ choices: ['blue'] }), false],
])('checks %s against the form', (_name, reply, fits) => {
  expect(fitsQuestions(form, reply)).toBe(fits)
})

test('writes each answer under its question and marks skipped questions', () => {
  expect(
    replyText(
      form,
      answered(
        { choices: ['green'] },
        { choices: ['S'], text: 'XL' },
        { choices: [] },
        { choices: [], text: 'Ana' },
      ),
    ),
  ).toBe(
    'Which color?\nAnswer: green\n\nWhich sizes?\nAnswer: S, XL\n\nReady?\nAnswer: Skipped\n\nName?\nAnswer: Ana',
  )
})
