import { InputId, ThreadId } from '@harness/contracts/ids'
import {
  fitsQuestions,
  isAnswered,
  QuestionDecision,
  QuestionReply,
  replyText,
} from '@harness/contracts/question'
import type { Question, QuestionAnswer } from '@harness/contracts/question'
import { threadInputLength } from '@harness/contracts/workspace-rpc'
import { Schema } from 'effect'

export const DecisionConsent = Schema.Struct({
  thread: ThreadId,
  request: QuestionDecision,
  target: Schema.NullOr(Schema.String),
  stale: Schema.optionalKey(Schema.Literal(true)),
})

const QuestionDraft = Schema.Struct({
  choices: Schema.Array(Schema.String),
  text: Schema.String,
  decisionConsent: Schema.optionalKey(DecisionConsent),
})

export type QuestionDraft = typeof QuestionDraft.Type

export const blankDraft: QuestionDraft = { choices: [], text: '' }

export const DecisionSubmission = Schema.Struct({ inputId: InputId, reply: QuestionReply })

export const AnswerDraft = Schema.Struct({
  active: Schema.Number,
  drafts: Schema.Array(QuestionDraft),
  inputId: Schema.NullOr(InputId),
  dismissed: Schema.Boolean,
  submission: Schema.optionalKey(DecisionSubmission),
})

export type AnswerDraft = typeof AnswerDraft.Type

type Submitted = Pick<AnswerDraft, 'inputId'> & {
  readonly submission?: typeof DecisionSubmission.Type | null
}

export const submissionOf = ({ inputId, submission }: Submitted) =>
  submission && submission.inputId === inputId ? submission : undefined

export const repeatableSubmission = (state: Submitted & { readonly sending: boolean }) =>
  state.sending ? undefined : submissionOf(state)

export const draftAnswer = ({ choices, text }: QuestionDraft): QuestionAnswer => {
  const trimmed = text.trim()

  return trimmed === '' ? { choices } : { choices, text: trimmed }
}

export const pickedDraft = (
  question: Question,
  { text, choices }: QuestionDraft,
  label: string,
): QuestionDraft => {
  if (question.field !== 'MultipleChoice') {
    return { choices: choices.includes(label) ? [] : [label], text: '' }
  }

  return {
    text,
    choices: choices.includes(label)
      ? choices.filter((choice) => choice !== label)
      : question.options.flatMap(({ label: option }) =>
          option === label || choices.includes(option) ? [option] : [],
        ),
  }
}

export const proposedText = ({ field }: Question, text: string) =>
  field === 'LongText' ? text.replaceAll(/\r\n?/gu, '\n') : text.replaceAll(/[\r\n]+/gu, ' ').trim()

export const editedDraft = (
  question: Question,
  { choices }: QuestionDraft,
  text: string,
): QuestionDraft =>
  question.field === 'SingleChoice' && text.trim() !== ''
    ? { choices: [], text }
    : { choices, text }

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
