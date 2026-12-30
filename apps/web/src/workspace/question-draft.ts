import { InputId } from '@harness/contracts/ids'
import { fitsQuestions, isAnswered, replyText } from '@harness/contracts/question'
import type { Question, QuestionAnswer, QuestionReply } from '@harness/contracts/question'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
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

type Drafts = ReadonlyArray<QuestionDraft>

export const answeredAt = (drafts: Drafts, index: number) =>
  isAnswered(draftAnswer(drafts[index] ?? blankDraft))

const answeredReply = (drafts: Drafts): QuestionReply => ({
  _tag: 'Answered',
  answers: drafts.map(draftAnswer),
})

export const exceedsInput = (questions: ReadonlyArray<Question>, drafts: Drafts) =>
  replyText(questions, answeredReply(drafts)).length > threadInputLength

export const draftedReply = (questions: ReadonlyArray<Question>, drafts: Drafts) => {
  const reply = answeredReply(drafts)

  return fitsQuestions(questions, reply) && !exceedsInput(questions, drafts) ? reply : undefined
}
