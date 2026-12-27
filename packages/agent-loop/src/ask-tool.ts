import {
  headerLength,
  optionLimit,
  previewLength,
  previewsFit,
  previewsLength,
  questionLimit,
  yesNoOptions,
} from '@harness/contracts/question'
import type { Question, QuestionField } from '@harness/contracts/question'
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

const AskOption = Schema.Struct({
  label: text,
  description: Schema.optionalKey(text),
})

const AskQuestion = Schema.Struct({
  header: Schema.optionalKey(text.check(Schema.isMaxLength(headerLength))),
  question: text,
  type: Schema.optionalKey(
    AskType.annotate({
      description:
        'Only single_choice and multiple_choice take options. Defaults to single_choice with options, else short_text.',
    }),
  ),
  options: Schema.optionalKey(
    Schema.Array(AskOption)
      .check(Schema.isMaxLength(optionLimit))
      .annotate({
        description: `From 2 to ${optionLimit} distinct options. The user can also type an answer.`,
      }),
  ),
})

const AskArguments = Schema.Struct({
  questions: Schema.Array(AskQuestion)
    .check(Schema.isMinLength(1), Schema.isMaxLength(questionLimit))
    .annotate({ description: `From 1 to ${questionLimit} questions.` }),
})

export const askTool = toolDefinition({
  name: 'ask',
  description: `Ask the user up to ${questionLimit} questions in one form and wait for the answers. Ask everything that you need at once. A header is a tab label of at most ${headerLength} characters. An option description is one short sentence. The user can skip a question or dismiss the form.`,
  inputSchema: AskArguments,
})

const preview = Schema.optionalKey(text.check(Schema.isMaxLength(previewLength)))

const PreviewedQuestion = Schema.Struct({
  ...AskQuestion.fields,
  options: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...AskOption.fields, preview })).check(
      Schema.isMaxLength(optionLimit),
    ),
  ),
  preview,
  preview_size: Schema.optionalKey(Schema.Literals(['small', 'large'])),
})

const PreviewedArguments = Schema.Struct({
  questions: Schema.Array(PreviewedQuestion).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(questionLimit),
  ),
})

const decodeArguments = Schema.decodeUnknownResult(PreviewedArguments, {
  onExcessProperty: 'error',
})

const previewSizes = { small: 'Small', large: 'Large' } as const

const choiceTypes = new Set<AskType>(['single_choice', 'multiple_choice'])

const sharedFields = ({
  header,
  question,
  preview: context,
  preview_size: size,
}: typeof PreviewedQuestion.Type) => ({
  ...(header !== undefined && { header }),
  question,
  ...(context !== undefined && { preview: context }),
  ...(size !== undefined && { previewSize: previewSizes[size] }),
})

const toQuestion = (asked: typeof PreviewedQuestion.Type): Result.Result<Question, string> => {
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

export const decodeAsk = (input: Schema.Json) =>
  Result.flatMap(
    Result.mapError(
      decodeArguments(input),
      (error) => `Invalid arguments for ask: ${SchemaIssue.makeFormatterDefault()(error.issue)}`,
    ),
    ({ questions }) => Result.all(questions.map(toQuestion)),
  ).pipe(
    Result.filterOrFail(
      previewsFit,
      () => `The previews of one ask can have at most ${previewsLength} characters in total.`,
    ),
  )
