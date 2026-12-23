import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import {
  fitsQuestions,
  hasChoices,
  isAnswered,
  QuestionReply,
  Questions,
  replyText,
  takesFreeText,
} from '@harness/contracts/question'
import type { Question, QuestionAnswer } from '@harness/contracts/question'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Effect, Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { accountGuidance, checkoutFailureText } from '../checkout-failure.ts'
import { WorkspaceClient, workspaceFailure } from '../services/WorkspaceClient.ts'
import { checkoutRecovery } from './CheckoutRecovery.ts'

export class AnswerThreadQuestion extends Command.Service<AnswerThreadQuestion>()(
  'workspace/AnswerThreadQuestion',
  {
    args: {
      id: ThreadId,
      inputId: InputId,
      toolCallId: ToolCallId,
      questions: Questions,
      reply: QuestionReply,
    },
    success: InputId,
    error: WorkspaceError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* WorkspaceClient

      return ({ id, inputId, toolCallId, questions, reply }) =>
        client
          .SubmitThreadInput({
            id,
            inputId,
            text: replyText(questions, reply),
            answer: { toolCallId, reply },
          })
          .pipe(Effect.mapError(workspaceFailure))
    }),
  )
}

const QuestionDraft = Schema.Struct({ choices: Schema.Array(Schema.String), text: Schema.String })

type QuestionDraft = typeof QuestionDraft.Type

const blankDraft: QuestionDraft = { choices: [], text: '' }

type Reason = WorkspaceError['reason']

const failureCopy = new Map<Reason, string>([
  ['InvalidInput', 'This answer could not be accepted. The question may be closed.'],
  ['InvalidSettings', 'Check this thread’s working folder and model settings before retrying.'],
  ['InvalidAccount', accountGuidance],
  ['Busy', 'This thread is busy. Try again in a moment.'],
  ['Archived', 'Unarchive the thread before replying.'],
  ['OpenRun', 'Another run is active. Wait for it to finish before retrying.'],
  ['NotFound', 'This thread no longer exists.'],
  ['Unauthorized', 'Unlock Harness again to answer.'],
  ['ReadOnly', 'This workspace is read-only.'],
])

const failureText = (reason: Reason, dismissed: boolean) =>
  checkoutFailureText(reason) ??
  failureCopy.get(reason) ??
  (dismissed
    ? 'Could not dismiss the question. Try again.'
    : 'Could not send the answer. Try again.')

export const QuestionCardMessage = UiSchema.TaggedEnum({
  PickedTab: { index: Schema.Number },
  PickedOption: { label: Schema.String },
  EditedText: { text: Schema.String },
  PressedDigit: { digit: Schema.Number },
  PressedPrimary: { newInputId: InputId },
  PressedDismiss: { newInputId: InputId },
  SettledAnswer: { inputId: InputId, failure: Schema.NullOr(WorkspaceError.fields.reason) },
})

const QuestionCardDef = Html.component({
  name: 'QuestionCard',
  props: Schema.Struct({
    id: ThreadId,
    toolCallId: ToolCallId,
    questions: Questions,
    live: Schema.Boolean,
  }),
  model: Schema.Struct({
    active: Schema.Number,
    drafts: Schema.Array(QuestionDraft),
    inputId: Schema.NullOr(InputId),
    dismissed: Schema.Boolean,
    sending: Schema.Boolean,
    failure: Schema.NullOr(WorkspaceError.fields.reason),
  }),
  message: QuestionCardMessage,
})

const draftAnswer = ({ choices, text }: QuestionDraft): QuestionAnswer => {
  const trimmed = text.trim()

  return trimmed === '' ? { choices } : { choices, text: trimmed }
}

const pickedDraft = (question: Question, draft: QuestionDraft, label: string): QuestionDraft => {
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

const editedDraft = (question: Question, draft: QuestionDraft, text: string): QuestionDraft =>
  question.field === 'SingleChoice' && text.trim() !== ''
    ? { choices: [], text }
    : { ...draft, text }

const answeredAt = (drafts: ReadonlyArray<QuestionDraft>, index: number) =>
  isAnswered(draftAnswer(drafts[index] ?? blankDraft))

type Props = typeof QuestionCardDef.props.Type

type Model = typeof QuestionCardDef.model.Type

const editedDrafts = (
  { questions }: Props,
  { active, drafts }: Model,
  change: (question: Question, draft: QuestionDraft) => QuestionDraft,
) => {
  const question = questions[active]

  return question === undefined
    ? drafts
    : drafts.map((draft, index) => (index === active ? change(question, draft) : draft))
}

const answer = ({ id, toolCallId, questions }: Props, inputId: InputId, reply: QuestionReply) =>
  AnswerThreadQuestion.make({ id, inputId, toolCallId, questions, reply }).pipe(
    Command.match({
      onSuccess: () => QuestionCardMessage.SettledAnswer({ inputId, failure: null }),
      onFailure: ({ reason }) => QuestionCardMessage.SettledAnswer({ inputId, failure: reason }),
    }),
  )

const answeredReply = ({ drafts }: Model): QuestionReply => ({
  _tag: 'Answered',
  answers: drafts.map(draftAnswer),
})

const tooLong = ({ questions }: Props, model: Model) =>
  replyText(questions, answeredReply(model)).length > threadInputLength

const noticeOf = (props: Props, model: Model) => {
  if (model.failure !== null) {
    return failureText(model.failure, model.dismissed)
  }

  return tooLong(props, model) ? 'Shorten your answers to send them.' : undefined
}

const replyOf = (props: Props, model: Model): QuestionReply | undefined => {
  const reply = answeredReply(model)

  return fitsQuestions(props.questions, reply) && !tooLong(props, model) ? reply : undefined
}

export const QuestionCardNoDeps = QuestionCardDef.make({
  init: ($) =>
    $.set({
      active: 0,
      drafts: $.props.questions.map(() => blankDraft),
      inputId: null,
      dismissed: false,
      sending: false,
      failure: null,
    }),
  update: {
    PickedTab: ($, { index }) =>
      index >= 0 && index < $.props.questions.length ? $.evolve({ active: index }) : $.model,
    PickedOption: ($, { label }) =>
      $.model.sending
        ? $.model
        : $.evolve({
            inputId: null,
            failure: null,
            drafts: editedDrafts($.props, $.model, (question, draft) =>
              pickedDraft(question, draft, label),
            ),
          }),
    EditedText: ($, { text }) =>
      $.model.sending
        ? $.model
        : $.evolve({
            inputId: null,
            failure: null,
            drafts: editedDrafts($.props, $.model, (question, draft) =>
              editedDraft(question, draft, text),
            ),
          }),
    PressedDigit: ($, { digit }) => {
      const option = $.props.questions[$.model.active]?.options[digit - 1]

      return option === undefined || $.model.sending
        ? $.model
        : $.evolve({
            inputId: null,
            failure: null,
            drafts: editedDrafts($.props, $.model, (question, draft) =>
              pickedDraft(question, draft, option.label),
            ),
          })
    },
    PressedPrimary: ($, { newInputId }) => {
      if ($.model.active < $.props.questions.length - 1) {
        return $.evolve({ active: $.model.active + 1 })
      }

      const reply = replyOf($.props, $.model)

      if (reply === undefined || !$.props.live || $.model.sending) {
        return $.model
      }

      const inputId = $.model.dismissed ? newInputId : ($.model.inputId ?? newInputId)

      return $.evolve({ inputId, dismissed: false, sending: true, failure: null }).run(
        answer($.props, inputId, reply),
      )
    },
    PressedDismiss: ($, { newInputId }) => {
      if (!$.props.live || $.model.sending) {
        return $.model
      }

      const inputId = $.model.dismissed ? ($.model.inputId ?? newInputId) : newInputId

      return $.evolve({ inputId, dismissed: true, sending: true, failure: null }).run(
        answer($.props, inputId, { _tag: 'Dismissed' }),
      )
    },
    SettledAnswer: ($, { inputId, failure }) =>
      inputId !== $.model.inputId || failure === null
        ? $.model
        : $.evolve({ sending: false, failure }),
  },
  view: (h, model) => {
    const { questions } = h.props
    const question = questions[model.active] ?? questions[0]
    const draft = model.drafts[model.active] ?? blankDraft

    if (question === undefined) {
      return h.div.class('question-area')
    }

    const recovery = h.props.live && checkoutRecovery(h, h.props.id, model.failure)
    const notice = noticeOf(h.props, model)

    return h.div.class('question-area').children(
      recovery || (notice && h.p.class('composer-notice').attr('role', 'alert').children(notice)),
      h.div
        .class('question-card')
        .attr('aria-busy', `${model.sending}`)
        .on('keydown', digitMessage, { preventDefault: true })
        .children(
          questions.length > 1 && questionTabs(h, questions, model.drafts, model.active),
          h.div
            .class('question-body')
            .children(
              questionPrompt(h, question),
              hasChoices(question)
                ? optionList(h, question, draft, model.sending)
                : answerField(h, question, draft, model.sending),
            ),
          questionActions(h, h.props, model),
        ),
    )
  },
})

const freshInputId = () => InputId.make(crypto.randomUUID())

const digitMessage = ({
  key,
  editable,
  ctrl,
  meta,
  alt,
  composing,
}: {
  readonly key: string
  readonly editable: boolean
  readonly ctrl: boolean
  readonly meta: boolean
  readonly alt: boolean
  readonly composing: boolean
}) =>
  !editable && !ctrl && !meta && !alt && !composing && /^[1-9]$/u.test(key)
    ? QuestionCardMessage.PressedDigit({ digit: Number(key) })
    : undefined

const primaryLabel = (last: boolean, answered: boolean) => {
  if (last) {
    return 'Submit'
  }

  return answered ? 'Next' : 'Skip'
}

type H = Html.H<typeof QuestionCardMessage.Type>

const questionPrompt = (h: H, question: Question) =>
  h.div
    .class('question-prompt')
    .children(
      h.p.class('question-text').attr('id', 'question-text').children(question.question),
      question.field === 'MultipleChoice' &&
        h.p.class('question-hint').children('Choose any that apply'),
    )

const questionActions = (h: H, props: Props, model: Model) => {
  const { live } = props
  const last = model.active === props.questions.length - 1
  const answered = answeredAt(model.drafts, model.active)
  const dismissing = model.sending && model.dismissed
  const submitting = last && model.sending && !model.dismissed

  return h.div.class('question-actions').children(
    h.button
      .class(buttonClass({ variant: 'ghost' }))
      .attrs({ type: 'button', 'aria-busy': `${dismissing}` })
      .disabled(!live || model.sending)
      .on('click', () => QuestionCardMessage.PressedDismiss({ newInputId: freshInputId() }))
      .children(dismissing ? 'Dismissing…' : 'Dismiss'),
    h.button
      .class(buttonClass({}))
      .attrs({ type: 'button', 'aria-busy': `${submitting}` })
      .disabled(last && (!live || model.sending || replyOf(props, model) === undefined))
      .on('click', () => QuestionCardMessage.PressedPrimary({ newInputId: freshInputId() }))
      .children(submitting ? 'Submitting…' : primaryLabel(last, answered)),
  )
}

const questionTabs = (
  h: H,
  questions: ReadonlyArray<Question>,
  drafts: ReadonlyArray<QuestionDraft>,
  active: number,
) =>
  h.div.class('question-tabs').children(
    h.div
      .class('question-tab-list')
      .attrs({ role: 'tablist', 'aria-label': 'Questions' })
      .children(
        questions.map((question, index) => {
          const answered = answeredAt(drafts, index)

          return h.button
            .key(String(index))
            .class('question-tab')
            .attrs({
              type: 'button',
              role: 'tab',
              'aria-selected': `${index === active}`,
              'data-answered': `${answered}`,
            })
            .on('click', QuestionCardMessage.PickedTab({ index }))
            .children(
              icon(h, answered ? 'circleCheck' : 'circle'),
              question.header ?? `Question ${index + 1}`,
            )
        }),
      ),
    h.span.class('question-count').children(`${active + 1} of ${questions.length}`),
  )

const marker = (h: H, chosen: boolean, number: number) =>
  h.span
    .class('question-marker')
    .attr('aria-hidden', 'true')
    .children(chosen ? icon(h, 'check') : String(number))

const optionList = (h: H, question: Question, draft: QuestionDraft, sending: boolean) => {
  const multiple = question.field === 'MultipleChoice'
  const other = draft.text.trim() !== ''

  return h.div
    .key(question.question)
    .class('question-options')
    .attrs({ role: multiple ? 'group' : 'radiogroup', 'aria-labelledby': 'question-text' })
    .children(
      question.options.map(({ label, description }, index) => {
        const chosen = draft.choices.includes(label)

        return h.button
          .key(label)
          .class('question-option')
          .attrs({
            type: 'button',
            role: multiple ? 'checkbox' : 'radio',
            'aria-checked': `${chosen}`,
            'data-chosen': `${chosen}`,
          })
          .disabled(sending)
          .on('click', QuestionCardMessage.PickedOption({ label }))
          .children(
            marker(h, chosen, index + 1),
            h.span
              .class('question-option-text')
              .children(
                h.span.class('question-option-label').children(label),
                description !== undefined &&
                  h.span.class('question-option-description').children(description),
              ),
          )
      }),
      takesFreeText(question) &&
        h.label
          .key('other')
          .class('question-option question-other')
          .attr('data-chosen', `${other}`)
          .children(
            marker(h, other, question.options.length + 1),
            h.input
              .attrs({
                type: 'text',
                placeholder: 'Type something…',
                'aria-label': 'Your own answer',
                maxlength: String(threadInputLength),
                readonly: sending ? '' : undefined,
              })
              .value(draft.text)
              .on('input', ({ value }) => QuestionCardMessage.EditedText({ text: value })),
          ),
    )
}

const edited = ({ value }: { readonly value: string }) =>
  QuestionCardMessage.EditedText({ text: value })

const answerField = (h: H, question: Question, draft: QuestionDraft, sending: boolean) => {
  const attributes = {
    placeholder: 'Your answer',
    'aria-labelledby': 'question-text',
    maxlength: String(threadInputLength),
    readonly: sending ? '' : undefined,
  }

  return h.div
    .key(question.question)
    .class('question-field')
    .children(
      question.field === 'LongText'
        ? h.textarea
            .attrs({ ...attributes, rows: '5' })
            .value(draft.text)
            .on('input', edited)
        : h.input
            .attrs({ ...attributes, type: 'text' })
            .value(draft.text)
            .on('input', edited)
            .on(
              'keydown',
              ({ key, shift, composing }) =>
                key === 'Enter' && !shift && !composing
                  ? QuestionCardMessage.PressedPrimary({ newInputId: freshInputId() })
                  : undefined,
              { preventDefault: true },
            ),
    )
}

export const QuestionCard = QuestionCardNoDeps.pipe(
  Component.provide(AnswerThreadQuestion.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
