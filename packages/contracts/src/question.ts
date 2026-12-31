import { Schema, Struct } from 'effect'

import { decisionNumber, decisionPhrase } from './decision-fields.ts'

export const questionLimit = 4
export const optionLimit = 6
export const headerLength = 24
const previewLength = 16_000
export const previewsLength = 64_000

const questionText = Schema.NonEmptyString.check(Schema.isTrimmed())

export const QuestionField = Schema.Literals([
  'SingleChoice',
  'MultipleChoice',
  'YesNo',
  'ShortText',
  'LongText',
])

export type QuestionField = typeof QuestionField.Type

export const previewText = Schema.String.check(
  Schema.isPattern(/\S/u),
  Schema.isMaxLength(previewLength),
)

const PreviewSize = Schema.Literals(['Small', 'Large'])

const QuestionOption = Schema.Struct({
  label: questionText,
  description: Schema.optionalKey(questionText),
  preview: Schema.optionalKey(previewText),
})

type QuestionOption = typeof QuestionOption.Type

export const Question = Schema.Struct({
  header: Schema.optionalKey(questionText.check(Schema.isMaxLength(headerLength))),
  question: questionText,
  field: QuestionField,
  options: Schema.Array(QuestionOption),
  preview: Schema.optionalKey(previewText),
  previewSize: Schema.optionalKey(PreviewSize),
  decision: Schema.optionalKey(Schema.Literal(true)),
  replaces: Schema.optionalKey(decisionNumber),
})

export type Question = typeof Question.Type

export const Questions = Schema.Array(Question).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(questionLimit),
)

export const QuestionDecision = Schema.Struct({
  project: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  choice: decisionPhrase,
  replaces: Schema.NullOr(decisionNumber),
})

export type QuestionDecision = typeof QuestionDecision.Type

export const QuestionAnswer = Schema.Struct({
  choices: Schema.Array(questionText),
  text: Schema.optionalKey(questionText),
  saveDecision: Schema.optionalKey(QuestionDecision),
})

export type QuestionAnswer = typeof QuestionAnswer.Type

export const QuestionReply = Schema.TaggedUnion({
  Answered: { answers: Schema.Array(QuestionAnswer) },
  Dismissed: {},
})

export type QuestionReply = typeof QuestionReply.Type

export const confirmedDecisions = (reply: QuestionReply | undefined) =>
  reply?._tag === 'Answered'
    ? reply.answers.flatMap(({ saveDecision }) => (saveDecision ? [saveDecision] : []))
    : []

export const yesNoOptions: ReadonlyArray<QuestionOption> = [{ label: 'Yes' }, { label: 'No' }]

export const hasChoices = ({ field }: Pick<Question, 'field'>) =>
  field === 'SingleChoice' || field === 'MultipleChoice' || field === 'YesNo'

export const takesFreeText = ({ field }: Pick<Question, 'field'>) => field !== 'YesNo'

export const isAnswered = ({ choices, text }: QuestionAnswer) =>
  choices.length > 0 || text !== undefined

export const legacyQuestion = (question: string, options: ReadonlyArray<string>): Question => ({
  question,
  field: options.length === 0 ? 'ShortText' : 'SingleChoice',
  options: options.map((label) => ({ label })),
})

const fitsQuestion = (question: Question, { choices, text }: QuestionAnswer) => {
  const labels = new Set(question.options.map(({ label }) => label))

  if (!hasChoices(question)) {
    return choices.length === 0
  }

  if (text !== undefined && !takesFreeText(question)) {
    return false
  }

  const picked = choices.length + (text === undefined ? 0 : 1)

  return (
    new Set(choices).size === choices.length &&
    choices.every((choice) => labels.has(choice)) &&
    (question.field === 'MultipleChoice' || picked <= 1)
  )
}

const isDecisionChoice = Schema.is(QuestionDecision.fields.choice)

export const decisionChoice = (question: Question, answer: QuestionAnswer): string | undefined => {
  if (question.decision !== true || !isAnswered(answer) || !fitsQuestion(question, answer)) {
    return undefined
  }

  const choice = `${question.question} ${decisionAnswer(answer)}`

  return isDecisionChoice(choice) ? choice : undefined
}

const fitsAnswer = (question: Question, answer: QuestionAnswer) => {
  const { saveDecision } = answer

  return saveDecision === undefined
    ? fitsQuestion(question, answer)
    : saveDecision.replaces === (question.replaces ?? null) &&
        saveDecision.choice === decisionChoice(question, answer)
}

export const fitsQuestions = (questions: ReadonlyArray<Question>, reply: QuestionReply) =>
  reply._tag === 'Dismissed' ||
  (reply.answers.length === questions.length &&
    reply.answers.some(isAnswered) &&
    questions.every((question, index) => {
      const answer = reply.answers[index]

      return answer !== undefined && fitsAnswer(question, answer)
    }))

export const previewsFit = (questions: ReadonlyArray<Question>) =>
  questions
    .flatMap(({ preview = '', options }) => [
      preview,
      ...options.map((option) => option.preview ?? ''),
    ])
    .reduce((total, preview) => total + preview.length, 0) <= previewsLength

export const withoutPreviews = (questions: ReadonlyArray<Question>): ReadonlyArray<Question> =>
  questions.map((question) => ({
    ...Struct.omit(question, ['preview', 'previewSize']),
    options: question.options.map((option) => Struct.omit(option, ['preview'])),
  }))

export const chosenPreviews = (questions: ReadonlyArray<Question>, reply: QuestionReply) =>
  reply._tag === 'Dismissed'
    ? []
    : questions.map(({ options }, index) =>
        options.flatMap(({ label, preview }) =>
          preview !== undefined && reply.answers[index]?.choices.includes(label) ? [preview] : [],
        ),
      )

const answerParts = ({ choices, text }: QuestionAnswer) => [
  ...choices,
  ...(text === undefined ? [] : [text]),
]

export const answerLine = (answer: QuestionAnswer) => answerParts(answer).join(', ')

const quoted = (value: string) => JSON.stringify(value)

const decisionAnswer = (answer: QuestionAnswer) => {
  const parts = answerParts(answer)

  return parts.length > 1 || parts[0]?.startsWith('"')
    ? parts.map(quoted).join(', ')
    : parts.join('')
}

const answerLines = (answer: QuestionAnswer | undefined) => {
  if (answer === undefined || !isAnswered(answer)) {
    return ['Skipped.']
  }

  const { choices, text } = answer

  return [
    ...(choices.length === 0 ? [] : [`Chosen: ${choices.map(quoted).join(', ')}`]),
    ...(text === undefined ? [] : [`Own answer: ${quoted(text)}`]),
  ]
}

export const replyText = (questions: ReadonlyArray<Question>, reply: QuestionReply) => {
  if (reply._tag === 'Dismissed') {
    return questions.length === 1
      ? 'The user dismissed the question without answering.'
      : 'The user dismissed the questions without answering.'
  }

  return questions
    .map((question, index) => [question.question, ...answerLines(reply.answers[index])].join('\n'))
    .join('\n\n')
}
