import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import {
  fitsQuestions,
  hasChoices,
  isAnswered,
  Questions,
  replyText,
} from '@harness/contracts/question'
import type { Question, QuestionReply } from '@harness/contracts/question'
import { threadInputLength, WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html, HtmlCommand } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { answerFailureText } from '../answer-failure.ts'
import { AnswerThreadQuestion } from '../answer-question.ts'
import { arrivalAttributes, FocusArrival } from '../arrival-focus.ts'
import {
  AnswerDraft,
  blankDraft,
  draftAnswer,
  editedDraft,
  pickedDraft,
  unansweredDraft,
} from '../question-draft.ts'
import type { QuestionDraft } from '../question-draft.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { DockedPreview } from '../worker-panel.ts'
import { checkoutRecovery } from './CheckoutRecovery.ts'
import { questionContext } from './QuestionContext.ts'
import { previewAt, questionOptions, splitsPreviews } from './QuestionOptions.ts'

const QuestionPrompt = Html.ref('QuestionPrompt', 'p')

export const QuestionCardMessage = UiSchema.TaggedEnum({
  PickedTab: { index: Schema.Number },
  PickedOption: { label: Schema.String },
  EditedText: { text: Schema.String },
  PressedDigit: { digit: Schema.Number },
  PointedOption: { label: Schema.String },
  ToggledPreviewPanel: {},
  PressedPrimary: {
    newInputId: InputId,
    fromAnswerField: Schema.optionalKey(Schema.Literal(true)),
  },
  PressedDismiss: { newInputId: InputId },
  SettledAnswer: { inputId: InputId, failure: Schema.NullOr(WorkspaceError.fields.reason) },
})

export const QuestionCardEvents = UiSchema.TaggedEnum({
  Edited: { draft: AnswerDraft },
  ChangedPreview: { question: Schema.Number, option: Schema.NullOr(Schema.String) },
  Submitted: { inputId: InputId },
  Settled: { accepted: Schema.Boolean },
})

const QuestionCardDef = Html.component({
  name: 'QuestionCard',
  props: Schema.Struct({
    id: ThreadId,
    toolCallId: ToolCallId,
    questions: Questions,
    live: Schema.Boolean,
    saved: Schema.optionalKey(AnswerDraft),
    next: Schema.optionalKey(Schema.String),
    arrived: Schema.optionalKey(Schema.Boolean),
    inline: Schema.optionalKey(Schema.Boolean),
    docked: Schema.optionalKey(DockedPreview),
    team: Schema.optionalKey(Schema.Literals(['Confirm', 'DismissOnly'])),
  }),
  model: Schema.Struct({
    ...AnswerDraft.fields,
    pointed: Schema.NullOr(Schema.String),
    sending: Schema.Boolean,
    failure: Schema.NullOr(WorkspaceError.fields.reason),
  }),
  message: QuestionCardMessage,
  events: QuestionCardEvents,
})

const answeredAt = (drafts: ReadonlyArray<QuestionDraft>, index: number) =>
  isAnswered(draftAnswer(drafts[index] ?? blankDraft))

type Props = typeof QuestionCardDef.props.Type

type Model = typeof QuestionCardDef.model.Type

const dismissOnly = ({ team }: Props) => team === 'DismissOnly'

const dockedOption = ({ docked }: Props, active: number) =>
  docked?.question === active ? docked.option : undefined

const changedPreview = ({ questions }: Props, { drafts, pointed }: Model, question: number) =>
  QuestionCardEvents.ChangedPreview({
    question,
    option: previewAt(questions, drafts, question, pointed),
  })

const moved = <A extends { readonly emit: (event: typeof QuestionCardEvents.Type) => A }>(
  step: A & { readonly model: Model },
  props: Props,
) =>
  props.docked === undefined
    ? kept(step)
    : kept(step).emit(changedPreview(props, step.model, step.model.active))

const redrafted = (
  { questions }: Props,
  { active, drafts }: Model,
  change: (question: Question, draft: QuestionDraft, text: string) => QuestionDraft,
  text: string,
) => {
  const question = questions[active]

  return {
    inputId: null,
    failure: null,
    drafts:
      question === undefined
        ? drafts
        : drafts.map((draft, index) => (index === active ? change(question, draft, text) : draft)),
  }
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
  if (model.failure !== null && (!dismissOnly(props) || model.dismissed)) {
    return answerFailureText(model.failure, model.dismissed)
  }

  return !dismissOnly(props) && tooLong(props, model)
    ? 'Shorten your answers to send them.'
    : undefined
}

const replyOf = (props: Props, model: Model): QuestionReply | undefined => {
  const reply = answeredReply(model)

  return fitsQuestions(props.questions, reply) && !tooLong(props, model) ? reply : undefined
}

const kept = <A>(step: {
  readonly model: Model
  readonly emit: (event: typeof QuestionCardEvents.Type) => A
}) => {
  const { active, drafts, inputId, dismissed } = step.model

  return step.emit(QuestionCardEvents.Edited({ draft: { active, drafts, inputId, dismissed } }))
}

export const QuestionCardNoDeps = QuestionCardDef.make({
  init: ($) =>
    $.set({
      ...unansweredDraft($.props.questions),
      ...$.props.saved,
      pointed: null,
      sending: false,
      failure: null,
    }),
  update: {
    PickedTab: ($, { index }) =>
      index >= 0 && index < $.props.questions.length
        ? moved($.evolve({ active: index, pointed: null }), $.props)
        : $.model,
    PickedOption: ($, { label }) =>
      $.model.sending ? $.model : kept($.evolve(redrafted($.props, $.model, pickedDraft, label))),
    EditedText: ($, { text }) =>
      $.model.sending ? $.model : kept($.evolve(redrafted($.props, $.model, editedDraft, text))),
    PressedDigit: ($, { digit }) => {
      const option = $.props.questions[$.model.active]?.options[digit - 1]

      return option === undefined || $.model.sending || dismissOnly($.props)
        ? $.model
        : kept($.evolve(redrafted($.props, $.model, pickedDraft, option.label)))
    },
    PointedOption: ($, { label }) => {
      const next = $.evolve({ pointed: label })

      const docked = dockedOption($.props, $.model.active)

      return docked === undefined || docked === label
        ? next
        : next.emit(QuestionCardEvents.ChangedPreview({ question: $.model.active, option: label }))
    },
    ToggledPreviewPanel: ($) =>
      $.emit(
        dockedOption($.props, $.model.active) === undefined
          ? changedPreview($.props, $.model, $.model.active)
          : QuestionCardEvents.ChangedPreview({ question: $.model.active, option: null }),
      ),
    PressedPrimary: ($, { newInputId, fromAnswerField }) => {
      if ($.model.active < $.props.questions.length - 1) {
        const next = moved($.evolve({ active: $.model.active + 1, pointed: null }), $.props)

        return fromAnswerField
          ? next.run(HtmlCommand.focus(QuestionPrompt, () => Component.noop))
          : next
      }

      const reply = replyOf($.props, $.model)

      if (reply === undefined || !$.props.live || $.model.sending || dismissOnly($.props)) {
        return $.model
      }

      const inputId = $.model.dismissed ? newInputId : ($.model.inputId ?? newInputId)

      return kept(
        $.evolve({ inputId, dismissed: false, sending: true, failure: null }).run(
          answer($.props, inputId, reply),
        ),
      ).emit(QuestionCardEvents.Submitted({ inputId }))
    },
    PressedDismiss: ($, { newInputId }) => {
      if (!$.props.live || $.model.sending) {
        return $.model
      }

      const inputId = $.model.dismissed ? ($.model.inputId ?? newInputId) : newInputId

      return kept(
        $.evolve({ inputId, dismissed: true, sending: true, failure: null }).run(
          answer($.props, inputId, { _tag: 'Dismissed' }),
        ),
      ).emit(QuestionCardEvents.Submitted({ inputId }))
    },
    SettledAnswer: ($, { inputId, failure }) => {
      if (inputId !== $.model.inputId) {
        return $.model
      }

      const settled = QuestionCardEvents.Settled({ accepted: failure === null })

      return failure === 'TeamProposalChanged'
        ? kept($.evolve({ ...unansweredDraft($.props.questions), sending: false, failure })).emit(
            settled,
          )
        : $.evolve(failure === null ? {} : { sending: false, failure }).emit(settled)
    },
  },
  view: (h, model) => {
    const { questions } = h.props
    const question = questions[model.active] ?? questions[0]
    const draft = model.drafts[model.active] ?? blankDraft
    const docked = dockedOption(h.props, model.active)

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
              questionPrompt(h, h.props, question, docked !== undefined),
              hasChoices(question)
                ? questionChoices(h, h.props, model, question, draft)
                : answerField(h, h.props, question, draft, model.sending),
            ),
          questionActions(h, h.props, model),
        ),
    )
  },
})

const freshInputId = () => InputId.make(crypto.randomUUID())

const pressedPrimary = () => QuestionCardMessage.PressedPrimary({ newInputId: freshInputId() })

const answerKeydown = ({ key, shift, composing, repeat }: Html.KeyPayload) =>
  key === 'Enter' && !shift && !composing && !repeat
    ? QuestionCardMessage.PressedPrimary({ newInputId: freshInputId(), fromAnswerField: true })
    : undefined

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

const optionMessages = {
  picked: (label: string) => QuestionCardMessage.PickedOption({ label }),
  pointed: (label: string) => QuestionCardMessage.PointedOption({ label }),
  edited: (text: string) => QuestionCardMessage.EditedText({ text }),
  answerKeydown,
}

const questionChoices = (
  h: H,
  props: Props,
  model: Model,
  question: Question,
  draft: QuestionDraft,
) => {
  const docked = dockedOption(props, model.active)

  return [
    questionContext(h, question, { id: props.id, team: props.team !== undefined }),
    !dismissOnly(props) &&
      questionOptions(h, optionMessages, {
        thread: props.id,
        index: model.active,
        question,
        draft,
        sending: model.sending,
        pointed: docked ?? model.pointed,
        docked: docked !== undefined,
      }),
  ]
}

const previewToggle = (h: H, docked: boolean) => {
  const label = docked ? 'Close the preview panel' : 'Open the preview in the side panel'

  return h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({ type: 'button', 'aria-label': label, 'aria-pressed': `${docked}` })
    .on('click', QuestionCardMessage.ToggledPreviewPanel())
    .children(icon(h, 'panelRight'))
}

const questionPrompt = (h: H, props: Props, question: Question, docked: boolean) => {
  const arrived = props.arrived === true

  const text = h.p
    .class('question-text')
    .attrs({ id: h.id('question-text'), ...arrivalAttributes(arrived), tabindex: '-1' })
    .ref(QuestionPrompt)
    .children(question.question)

  return h.div
    .class('question-prompt')
    .children(
      arrived ? text.onMount(FocusArrival({ target: 'Question' })) : text,
      question.field === 'MultipleChoice' &&
        h.p.class('question-hint').children('Choose any that apply'),
      props.inline !== true && splitsPreviews(question) && previewToggle(h, docked),
    )
}

const nextThread = (h: H, title: string | undefined) =>
  title !== undefined && h.span.class('question-next').children(`Next: ${title}`)

const primaryAction = (h: H, props: Props, model: Model) => {
  const last = model.active === props.questions.length - 1
  const answered = answeredAt(model.drafts, model.active)
  const submitting = last && model.sending && !model.dismissed

  return h.button
    .class(buttonClass({}))
    .attrs({ type: 'button', 'aria-busy': `${submitting}` })
    .disabled(last && (!props.live || model.sending || replyOf(props, model) === undefined))
    .on('click', pressedPrimary)
    .children(submitting ? 'Submitting…' : primaryLabel(last, answered))
}

const questionActions = (h: H, props: Props, model: Model) => {
  const dismissing = model.sending && model.dismissed

  return h.div.class('question-actions').children(
    nextThread(h, props.next),
    h.button
      .class(buttonClass({ variant: 'ghost' }))
      .attrs({ type: 'button', 'aria-busy': `${dismissing}` })
      .disabled(!props.live || model.sending)
      .on('click', () => QuestionCardMessage.PressedDismiss({ newInputId: freshInputId() }))
      .children(dismissing ? 'Dismissing…' : 'Dismiss'),
    !dismissOnly(props) && primaryAction(h, props, model),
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

const edited = ({ value }: { readonly value: string }) =>
  QuestionCardMessage.EditedText({ text: value })

const answerField = (
  h: H,
  props: Props,
  question: Question,
  draft: QuestionDraft,
  sending: boolean,
) => {
  const attributes = {
    placeholder: 'Your answer',
    'aria-labelledby': h.id('question-text'),
    maxlength: String(threadInputLength),
    readonly: sending ? '' : undefined,
  }

  return h.div
    .key(question.question)
    .class('question-field')
    .children(
      questionContext(h, question, {
        id: props.id,
        team: props.team !== undefined,
        answered: sending ? undefined : optionMessages.edited,
      }),
      question.field === 'LongText'
        ? h.textarea
            .attrs({ ...attributes, rows: '5' })
            .value(draft.text)
            .on('input', edited)
        : h.input
            .attrs({ ...attributes, type: 'text' })
            .value(draft.text)
            .on('input', edited)
            .on('keydown', answerKeydown, { preventDefault: true }),
    )
}

export const QuestionCard = QuestionCardNoDeps.pipe(
  Component.provide(AnswerThreadQuestion.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
