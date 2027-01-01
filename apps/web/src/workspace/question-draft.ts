import { InputId } from '@harness/contracts/ids'
import type { Question, QuestionAnswer } from '@harness/contracts/question'
import { Schema } from 'effect'

const QuestionDraft = Schema.Struct({ choices: Schema.Array(Schema.String), text: Schema.String })

export type QuestionDraft = typeof QuestionDraft.Type

export const blankDraft: QuestionDraft = { choices: [], text: '' }

export const AnswerDraft = Schema.Struct({
  active: Schema.Number,
  drafts: Schema.Array(QuestionDraft),
  inputId: Schema.NullOr(InputId),
  dismissed: Schema.Boolean,
})

export type AnswerDraft = typeof AnswerDraft.Type

export const draftAnswer = ({ choices, text }: QuestionDraft): QuestionAnswer => {
  const trimmed = text.trim()

  return trimmed === '' ? { choices } : { choices, text: trimmed }
}

export const pickedDraft = (
  question: Question,
  draft: QuestionDraft,
  label: string,
): QuestionDraft => {
  if (question.field !== 'MultipleChoice') {
    return { choices: draft.choices.includes(label) ? [] : [label], text: '' }
  }

  return {
    ...draft,
    choices: draft.choices.includes(label)
      ? draft.choices.filter((choice) => choice !== label)
      : question.options.flatMap(({ label: option }) =>
          option === label || draft.choices.includes(option) ? [option] : [],
        ),
  }
}

export const proposedText = ({ field }: Question, text: string) =>
  field === 'LongText' ? text.replaceAll(/\r\n?/gu, '\n') : text.replaceAll(/[\r\n]+/gu, ' ').trim()

export const editedDraft = (
  question: Question,
  draft: QuestionDraft,
  text: string,
): QuestionDraft =>
  question.field === 'SingleChoice' && text.trim() !== ''
    ? { choices: [], text }
    : { ...draft, text }

export const unansweredDraft = (questions: ReadonlyArray<Question>): AnswerDraft => ({
  active: 0,
  drafts: questions.map(() => blankDraft),
  inputId: null,
  dismissed: false,
})
