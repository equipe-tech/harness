import {
  headerLength,
  optionLimit,
  previewText,
  previewsFit,
  previewsLength,
  Question,
  questionLimit,
  yesNoOptions,
} from '@harness/contracts/question'
import type { QuestionField } from '@harness/contracts/question'
import { Result, Schema, SchemaIssue } from 'effect'

import { toolDefinition } from './tool-registry.ts'

const AskType = Schema.Literals([
  'single_choice',
  'multiple_choice',
  'yes_no',
  'short_text',
  'long_text',
])

type AskType = typeof AskType.Type

const askTypes: Record<AskType, QuestionField> = {
  single_choice: 'SingleChoice',
  multiple_choice: 'MultipleChoice',
  yes_no: 'YesNo',
  short_text: 'ShortText',
  long_text: 'LongText',
}

const text = Schema.Trim.check(Schema.isNonEmpty())

const TextOption = Schema.Struct({
  label: text,
  description: Schema.optionalKey(text),
})

const questionFields = <Option extends Schema.Top>(option: Option) => ({
  header: Schema.optionalKey(text.check(Schema.isMaxLength(headerLength))),
  question: text,
  type: Schema.optionalKey(
    AskType.annotate({
      description:
        'Only single_choice and multiple_choice take options. Defaults to single_choice with options, else short_text.',
    }),
  ),
  options: Schema.optionalKey(
    Schema.Array(option)
      .check(Schema.isMaxLength(optionLimit))
      .annotate({
        description: `From 2 to ${optionLimit} distinct options. The user can also type an answer.`,
      }),
  ),
})

const AskQuestion = Schema.Struct({
  ...questionFields(
    Schema.Struct({
      ...TextOption.fields,
      preview: Schema.optionalKey(
        previewText.annotate({
          description: 'Markdown that shows what this option looks like. It can hold a figure.',
        }),
      ),
    }),
  ),
  preview: Schema.optionalKey(
    previewText.annotate({
      description:
        'Markdown shown with the question. In a text question, a Page here can fill in the answer.',
    }),
  ),
  preview_size: Schema.optionalKey(
    Schema.Literals(['small', 'large']).annotate({
      description:
        'small puts the option previews side by side. large, the default, shows one at a time beside the list.',
    }),
  ),
  decision: Question.fields.decision.annotate({
    description:
      'Coordinator only, not in side chats. Set true only for a durable project decision that should guide future work. The user chooses whether to save the answer. Never use it to request permission or save automatically.',
  }),
  replaces: Question.fields.replaces.annotate({
    description:
      'With decision: true, give the positive number of a standing project decision that this answer would replace if the user confirms saving it.',
  }),
}).check(
  Schema.makeFilter(({ decision, replaces }) =>
    replaces === undefined || decision === true
      ? undefined
      : 'A replacement requires decision: true.',
  ),
)

const askArguments = <Question extends Schema.Top>(question: Question) =>
  Schema.Struct({
    questions: Schema.Array(question)
      .check(Schema.isMinLength(1), Schema.isMaxLength(questionLimit))
      .annotate({ description: `From 1 to ${questionLimit} questions.` }),
  })

const AskArguments = askArguments(AskQuestion)

const description = `Ask the user up to ${questionLimit} questions in one form and wait for the answers. Ask everything that you need at once. A header is a tab label of at most ${headerLength} characters. An option description is one short sentence. The user can skip a question or dismiss the form.`

export const askTool = toolDefinition({
  name: 'ask',
  description: `${description} Add a preview when an option is easier to judge by sight, up to ${previewsLength} characters in one call.`,
  inputSchema: AskArguments,
})

export const workerAskTool = toolDefinition({
  name: askTool.name,
  description,
  inputSchema: askArguments(Schema.Struct(questionFields(TextOption))),
})

const decodeArguments = Schema.decodeUnknownResult(AskArguments, {
  onExcessProperty: 'error',
})

const previewSizes = { small: 'Small', large: 'Large' } as const

const choiceTypes = new Set<AskType>(['single_choice', 'multiple_choice'])

const sharedFields = ({
  header,
  question,
  decision,
  replaces,
  preview: context,
  preview_size: size,
}: typeof AskQuestion.Type) => ({
  ...(header !== undefined && { header }),
  question,
  ...(decision !== undefined && { decision }),
  ...(replaces !== undefined && { replaces }),
  ...(context !== undefined && { preview: context }),
  ...(size !== undefined && { previewSize: previewSizes[size] }),
})

const toQuestion = (asked: typeof AskQuestion.Type): Result.Result<Question, string> => {
  const { type, options = [] } = asked
  const askType = type ?? (options.length > 0 ? 'single_choice' : 'short_text')
  const field = askTypes[askType]
  const shared = sharedFields(asked)

  if (!choiceTypes.has(askType)) {
    return options.length > 0
      ? Result.fail(`A ${askType} question takes no options.`)
      : Result.succeed({
          ...shared,
          field,
          options: askType === 'yes_no' ? yesNoOptions : [],
        })
  }

  if (options.length < 2) {
    return Result.fail(`A ${askType} question needs from 2 to ${optionLimit} options.`)
  }

  if (new Set(options.map(({ label }) => label)).size !== options.length) {
    return Result.fail('The options of a question need distinct labels.')
  }

  return Result.succeed({ ...shared, field, options })
}

export const decodeAsk = (input: Schema.Json, allowDecision = false) =>
  Result.flatMap(
    Result.mapError(
      decodeArguments(input),
      (error) => `Invalid arguments for ask: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
    ),
    ({ questions }) => Result.all(questions.map(toQuestion)),
  ).pipe(
    Result.filterOrFail(
      (questions) => allowDecision || !questions.some(({ decision }) => decision),
      () => 'Only a coordinator can mark a question as a project decision.',
    ),
    Result.filterOrFail(
      previewsFit,
      () => `The previews of one ask can have at most ${previewsLength} characters in total.`,
    ),
  )
