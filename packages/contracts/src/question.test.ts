import { expect, test } from 'bun:test'

import { Schema } from 'effect'

import { DecisionText } from './project-decisions.ts'
import { decisionChoice, fitsQuestions, replyText } from './question.ts'
import type { Question, QuestionDecision, QuestionReply } from './question.ts'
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

test('reads a saved worker question without options as one short text question', () => {
  const saved = JSON.stringify({
    _tag: 'TaskAsked',
    runId: 'run',
    toolCallId: 'task',
    question: 'Which folder?',
    options: [],
  })

  expect(Schema.decodeUnknownSync(payload)(saved)).toEqual<unknown>({
    _tag: 'TaskAsked',
    runId: 'run',
    toolCallId: 'task',
    questions: [{ question: 'Which folder?', field: 'ShortText', options: [] }],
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

const sizes: Question = {
  question: 'Which sizes?',
  field: 'MultipleChoice',
  options: [{ label: 'S' }, { label: 'M' }],
}

const name: Question = { question: 'Name?', field: 'ShortText', options: [] }

const form: ReadonlyArray<Question> = [
  {
    question: 'Which color?',
    field: 'SingleChoice',
    options: [{ label: 'blue' }, { label: 'green' }],
  },
  sizes,
  { question: 'Ready?', field: 'YesNo', options: [{ label: 'Yes' }, { label: 'No' }] },
  name,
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
    'Which color?\nChosen: "green"\n\nWhich sizes?\nChosen: "S"\nOwn answer: "XL"\n\nReady?\nSkipped.\n\nName?\nOwn answer: "Ana"',
  )
})

test('keeps the boundaries of chosen labels that contain a comma', () => {
  const labels: ReadonlyArray<Question> = [
    {
      question: 'Which?',
      field: 'MultipleChoice',
      options: [{ label: 'A, B' }, { label: 'A' }, { label: 'B' }],
    },
  ]

  expect(replyText(labels, answered({ choices: ['A, B'] }))).not.toBe(
    replyText(labels, answered({ choices: ['A', 'B'] })),
  )
})

const decisionQuestion: Question = {
  ...sizes,
  decision: true,
  replaces: 2,
}

const choice = { choices: ['M', 'S'], text: 'XL' }

const saveDecision: QuestionDecision = {
  project: 'project',
  version: 'v1',
  choice: 'Which sizes? "M", "S", "XL"',
  replaces: 2,
}

test('persists a marked question and confirmed answer without changing the tool result', () => {
  const reply = answered({ ...choice, saveDecision })

  expect(fitsQuestions([decisionQuestion], reply)).toBe(true)
  expect(decisionChoice(decisionQuestion, choice)).toBe('Which sizes? "M", "S", "XL"')

  expect(replyText([decisionQuestion], reply)).toBe(
    'Which sizes?\nChosen: "M", "S"\nOwn answer: "XL"',
  )

  const events = [
    {
      _tag: 'QuestionAsked',
      runId: 'run',
      toolCallId: 'ask',
      questions: [decisionQuestion],
    },
    {
      _tag: 'QuestionAnswered',
      runId: 'run',
      toolCallId: 'ask',
      inputId: 'input',
      text: 'Which sizes?\nChosen: "M", "S"\nOwn answer: "XL"',
      reply,
    },
  ]

  const decode = Schema.decodeUnknownSync(payload)
  const encode = Schema.encodeUnknownSync(payload)

  for (const event of events) {
    expect(JSON.parse(encode(decode(JSON.stringify(event))))).toEqual(event)
  }
})

test.each([
  [{ choices: ['CSV, JSON'] }, 'Which formats? CSV, JSON'],
  [{ choices: ['CSV', 'JSON'] }, 'Which formats? "CSV", "JSON"'],
  [{ choices: ['CSV'], text: 'JSON, XML' }, 'Which formats? "CSV", "JSON, XML"'],
  [{ choices: ['"CSV", "JSON"'] }, String.raw`Which formats? "\"CSV\", \"JSON\""`],
])('keeps the boundaries of each answer in the decision text: %j', (answer, expected) => {
  const formats: Question = {
    question: 'Which formats?',
    field: 'MultipleChoice',
    options: [
      { label: 'CSV, JSON' },
      { label: 'CSV' },
      { label: 'JSON' },
      { label: '"CSV", "JSON"' },
    ],
    decision: true,
  }

  expect(decisionChoice(formats, answer)).toBe(expected)
})

test('uses the project decision choice limit without shortening the answer', () => {
  const question: Question = { ...name, decision: true }
  const answer = { choices: [], text: 'x'.repeat(314) }
  const atLimit = `Name? ${'x'.repeat(314)}`
  const overLimit = `${atLimit}x`
  const isProjectChoice = Schema.is(DecisionText.fields.choice)

  expect(isProjectChoice(atLimit)).toBe(true)
  expect(isProjectChoice(overLimit)).toBe(false)
  expect(decisionChoice(question, answer)).toBe(atLimit)
  expect(decisionChoice(question, { ...answer, text: `${answer.text}x` })).toBeUndefined()
  expect(fitsQuestions([question], answered({ ...answer, text: `${answer.text}x` }))).toBe(true)
})

test.each([
  ['altered text', decisionQuestion, { ...choice, saveDecision: { ...saveDecision, choice: 'M' } }],
  [
    'another replacement target',
    decisionQuestion,
    { ...choice, saveDecision: { ...saveDecision, replaces: 3 } },
  ],
  [
    'no target for a replacement',
    decisionQuestion,
    { ...choice, saveDecision: { ...saveDecision, replaces: null } },
  ],
  [
    'a replacement target for a new decision',
    { ...sizes, decision: true },
    { ...choice, saveDecision },
  ],
  ['an ordinary question', sizes, { ...choice, saveDecision: { ...saveDecision, replaces: null } }],
  [
    'a skipped question',
    decisionQuestion,
    { choices: [], saveDecision: { ...saveDecision, choice: 'Which sizes?' } },
  ],
  [
    'an unknown option',
    decisionQuestion,
    { choices: ['XS'], saveDecision: { ...saveDecision, choice: 'Which sizes? XS' } },
  ],
] as const)('rejects consent for %s', (_name, question, answer) => {
  expect(fitsQuestions([question, name], answered(answer, { choices: [], text: 'Ana' }))).toBe(
    false,
  )
})

test('accepts confirmation to add a decision when the replacement is null', () => {
  const question: Question = { ...sizes, decision: true }
  const reply = answered({ ...choice, saveDecision: { ...saveDecision, replaces: null } })

  expect(fitsQuestions([question], reply)).toBe(true)
})
