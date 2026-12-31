import { InputId, ThreadId, ToolCallId } from '@harness/contracts/ids'
import { ProjectDecisions } from '@harness/contracts/project-decisions'
import { Questions } from '@harness/contracts/question'
import type { Question, QuestionReply } from '@harness/contracts/question'
import { WorkspaceError } from '@harness/contracts/workspace-rpc'
import { Layer, Schema } from 'effect'
import { Command, Component, UiSchema } from 'effect/ui'
import { Html } from 'effect/ui/html'

import { answerFailureText, decisionFailureOf } from '../answer-failure.ts'
import { BoardPick } from '../board-state.ts'
import {
  clearedDecision,
  confirmedReply,
  decisionCandidate,
  decisionCount,
  decisionNeedingReview,
  decisionReviewAt,
  reconciledDecisions,
  sameConsent,
  staleDecisions,
  withDecisionConsent,
} from '../question-decision.ts'
import {
  AnswerDraft,
  blankDraft,
  DecisionSubmission,
  draftedReply,
  editedDraft,
  exceedsInput,
  pickedDraft,
  repeatableSubmission,
  submissionOf,
} from '../question-draft.ts'
import type { QuestionDraft } from '../question-draft.ts'
import { WorkspaceClient } from '../services/WorkspaceClient.ts'
import { DockedPreview } from '../worker-panel.ts'
import { AnswerThreadQuestion } from './AnswerThreadQuestion.ts'
import { checkoutRecovery } from './CheckoutRecovery.ts'
import { digitMessage, pickedOnBoard, QuestionCardMessage } from './question-card-message.ts'
import { questionActions } from './QuestionActions.ts'
import { decisionNotice, questionDecision } from './QuestionDecision.ts'
import { questionFields, questionTabs } from './QuestionFields.ts'
import { previewAt } from './QuestionOptions.ts'
import { ThreadDecisions, ThreadDecisionsMessage } from './ThreadDecisions.ts'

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
    decisions: Schema.optionalKey(Schema.NullOr(ProjectDecisions)),
    saved: Schema.optionalKey(AnswerDraft),
    pick: Schema.optionalKey(BoardPick),
    next: Schema.optionalKey(Schema.String),
    arrived: Schema.optionalKey(Schema.Boolean),
    inline: Schema.optionalKey(Schema.Boolean),
    docked: Schema.optionalKey(DockedPreview),
  }),
  model: Schema.Struct({
    ...AnswerDraft.fields,
    submission: Schema.NullOr(DecisionSubmission),
    pointed: Schema.NullOr(Schema.String),
    sending: Schema.Boolean,
    failure: Schema.NullOr(WorkspaceError.fields.reason),
    decisionFailure: Schema.NullOr(Schema.Literals(['Conflict', 'Uncertain'])),
    held: Schema.NullOr(Schema.Struct(pickedOnBoard)),
  }),
  message: QuestionCardMessage,
  events: QuestionCardEvents,
  reads: { decisionSession: { provider: ThreadDecisions, optional: true } },
})

type Props = typeof QuestionCardDef.props.Type

type Model = typeof QuestionCardDef.model.Type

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

const boardDraft = (
  props: Props,
  model: Model,
  { question, label }: NonNullable<Model['held']>,
) => ({
  active: question,
  pointed: null,
  ...redrafted(
    props,
    { ...model, drafts: reconciledDecisions(props, model.drafts), active: question },
    pickedDraft,
    label,
  ),
})

const answer = (
  { id, toolCallId, questions }: Props,
  inputId: InputId,
  reply: QuestionReply,
  withDecisions = false,
) =>
  AnswerThreadQuestion.make({ id, inputId, toolCallId, questions, reply }).pipe(
    Command.match({
      onSuccess: () => QuestionCardMessage.SettledAnswer({ inputId, failure: null, withDecisions }),
      onFailure: ({ reason }) =>
        QuestionCardMessage.SettledAnswer({ inputId, failure: reason, withDecisions }),
    }),
  )

type DecisionSession = Component.Shared.Value<typeof ThreadDecisions>

const sameDecisionScope = (snapshot: ProjectDecisions | null, decisions: Props['decisions']) =>
  !snapshot || !decisions
    ? !snapshot && !decisions
    : snapshot.thread === decisions.thread &&
      snapshot.project === decisions.project &&
      snapshot.version === decisions.version

const capturePaused = ({ decisions }: Props, session: DecisionSession | undefined) =>
  session !== undefined &&
  (!session.live ||
    session.refreshing ||
    session.pending !== null ||
    !sameDecisionScope(session.view, decisions))

const savesPaused = (props: Props, { drafts }: Model, session: DecisionSession | undefined) =>
  decisionCount(drafts) > 0 && capturePaused(props, session)

const questionFeedback = (h: H, props: Props, model: Model, reviewAt: number, paused: boolean) => {
  const recovery = props.live && checkoutRecovery(h, props.id, model.failure)

  const notice =
    answerNotice(model) ??
    decisionNotice(model, reviewAt, paused) ??
    (exceedsInput(props.questions, model.drafts) ? 'Shorten your answers to send them.' : undefined)

  return [
    recovery,
    (!recovery || model.decisionFailure !== null) &&
      notice &&
      h.p.class('composer-notice').attr('role', 'alert').children(notice),
  ]
}

const answerNotice = ({ failure, decisionFailure, dismissed }: Model) =>
  failure !== null && decisionFailure === null ? answerFailureText(failure, dismissed) : undefined

const outgoing = (model: Model, reply: QuestionReply, newInputId: InputId, only: boolean) => {
  const repeated = only ? undefined : repeatableSubmission(model)
  const changed = only && decisionCount(model.drafts) > 0
  const inputId = changed || model.dismissed ? newInputId : (model.inputId ?? newInputId)

  return repeated ?? { inputId, reply }
}

const submission = (props: Props, model: Model, newInputId: InputId, only: boolean) => {
  const drafts = only ? model.drafts.map(clearedDecision) : model.drafts
  const reply = draftedReply(props.questions, drafts)

  if (reply === undefined || !props.live || model.sending) {
    return undefined
  }

  const withDecisions = decisionCount(drafts) > 0
  const sent = outgoing(model, confirmedReply(reply, drafts), newInputId, only)

  return {
    model: {
      drafts,
      inputId: sent.inputId,
      submission: withDecisions ? sent : null,
      dismissed: false,
      sending: true,
      failure: null,
      decisionFailure: null,
    },
    command: answer(props, sent.inputId, sent.reply, withDecisions),
  }
}

const kept = <A>(step: {
  readonly model: Model
  readonly emit: (event: typeof QuestionCardEvents.Type) => A
}) => {
  const { active, drafts, inputId, dismissed } = step.model
  const submission = submissionOf(step.model)

  return step.emit(
    QuestionCardEvents.Edited({
      draft: { active, drafts, inputId, dismissed, ...(submission && { submission }) },
    }),
  )
}

const changedDecisionDrafts = (props: Props, { drafts }: Model) => {
  const checked = reconciledDecisions(props, drafts)

  return checked.some((draft, index) => draft !== drafts[index]) ? checked : undefined
}

const initialDrafts = (props: Props) => {
  const drafts = props.saved?.drafts ?? props.questions.map(() => blankDraft)

  return props.decisions ? reconciledDecisions(props, drafts) : drafts
}

export const QuestionCardNoDeps = QuestionCardDef.make({
  init: ($) =>
    $.set({
      active: 0,
      inputId: null,
      dismissed: false,
      submission: null,
      ...$.props.saved,
      drafts: initialDrafts($.props),
      pointed: null,
      sending: false,
      failure: null,
      decisionFailure: $.props.saved?.submission ? 'Uncertain' : null,
      held: null,
    }),
  onPropsChange: ({ pick, decisions }, previous) => {
    if (pick && pick.serial !== previous.pick?.serial) {
      return QuestionCardMessage.PickedOnBoard({ question: pick.question, label: pick.label })
    }

    return decisions !== previous.decisions
      ? QuestionCardMessage.ChangedDecisionContext()
      : undefined
  },
  update: {
    PickedTab: ($, { index }) =>
      index >= 0 && index < $.props.questions.length
        ? moved($.evolve({ active: index, pointed: null }), $.props)
        : $.model,
    PickedOption: ($, { label }) =>
      $.model.sending ? $.model : kept($.evolve(redrafted($.props, $.model, pickedDraft, label))),
    PickedOnBoard: ($, { question, label }) => {
      const held = { question, label }

      if (!$.model.sending) {
        return kept($.evolve(boardDraft($.props, $.model, held)))
      }

      const drafts = changedDecisionDrafts($.props, $.model)

      return drafts ? kept($.evolve({ held, drafts })) : $.evolve({ held })
    },
    ChangedDecisionContext: ($) => {
      const drafts = changedDecisionDrafts($.props, $.model)

      return drafts ? kept($.evolve({ drafts })) : $.model
    },
    ToggledDecision: ($, { index, checked, consent }) => {
      const draft = $.model.drafts[index]

      if (draft === undefined || index !== $.model.active || $.model.sending || !$.props.live) {
        return $.model
      }

      const candidate = decisionCandidate($.props, $.props.questions[index], draft)

      if (
        !candidate ||
        !sameConsent(consent, candidate) ||
        capturePaused($.props, $.reads.decisionSession)
      ) {
        return $.model
      }

      const drafts = withDecisionConsent($.model.drafts, index, checked ? candidate : undefined)

      return kept($.evolve({ drafts, inputId: null }))
    },
    DiscardedDecision: ($, { index, consent }) => {
      const draft = $.model.drafts[index]

      if (!draft || index !== $.model.active || $.model.sending) {
        return $.model
      }

      const pending = decisionNeedingReview(
        draft,
        decisionCandidate($.props, $.props.questions[index], draft),
      )

      return pending && sameConsent(consent, pending)
        ? kept($.evolve({ drafts: withDecisionConsent($.model.drafts, index), inputId: null }))
        : $.model
    },
    EditedText: ($, { text }) =>
      $.model.sending ? $.model : kept($.evolve(redrafted($.props, $.model, editedDraft, text))),
    PressedDigit: ($, { digit }) => {
      const option = $.props.questions[$.model.active]?.options[digit - 1]

      return option === undefined || $.model.sending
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
    PressedPrimary: ($, { newInputId }) => {
      if ($.model.active < $.props.questions.length - 1) {
        return moved($.evolve({ active: $.model.active + 1, pointed: null }), $.props)
      }

      const repeats = repeatableSubmission($.model) !== undefined
      const reviewAt = repeats ? -1 : decisionReviewAt($.props, $.model.drafts)

      if (reviewAt >= 0) {
        return reviewAt === $.model.active || $.model.sending
          ? $.model
          : moved($.evolve({ active: reviewAt, pointed: null }), $.props)
      }

      if (!repeats && savesPaused($.props, $.model, $.reads.decisionSession)) {
        return $.model
      }

      const attempt = submission($.props, $.model, newInputId, false)

      return attempt === undefined
        ? $.model
        : kept($.evolve(attempt.model).run(attempt.command)).emit(
            QuestionCardEvents.Submitted({ inputId: attempt.model.inputId }),
          )
    },
    PressedAnswerOnly: ($, { newInputId }) => {
      const attempt = submission($.props, $.model, newInputId, true)

      return attempt === undefined
        ? $.model
        : kept($.evolve(attempt.model).run(attempt.command)).emit(
            QuestionCardEvents.Submitted({ inputId: attempt.model.inputId }),
          )
    },
    PressedDismiss: ($, { newInputId }) => {
      if (!$.props.live || $.model.sending) {
        return $.model
      }

      const inputId = $.model.dismissed ? ($.model.inputId ?? newInputId) : newInputId

      return kept(
        $.evolve({
          inputId,
          dismissed: true,
          sending: true,
          failure: null,
          decisionFailure: null,
        }).run(answer($.props, inputId, { _tag: 'Dismissed' })),
      ).emit(QuestionCardEvents.Submitted({ inputId }))
    },
    SettledAnswer: ($, { inputId, failure, withDecisions }) => {
      const { held } = $.model
      const settled = QuestionCardEvents.Settled({ accepted: failure === null })

      if (inputId !== $.model.inputId) {
        return $.model
      }

      if (failure === null) {
        return $.emit(settled)
      }

      const decisionFailure = withDecisions ? decisionFailureOf(failure) : null
      const conflicted = decisionFailure === 'Conflict'
      const drafts = conflicted ? staleDecisions($.model.drafts) : $.model.drafts
      const updates = held ? boardDraft($.props, { ...$.model, drafts }, held) : { drafts }

      const reopened = $.evolve({
        ...updates,
        sending: false,
        failure,
        decisionFailure,
        submission: conflicted ? null : $.model.submission,
        held: null,
      })

      const step = held || conflicted ? kept(reopened) : reopened

      return (
        conflicted
          ? step.send(
              ThreadDecisions,
              ThreadDecisionsMessage.RequestedRefresh({ thread: $.props.id }),
            )
          : step
      ).emit(settled)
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

    const reviewAt = decisionReviewAt(h.props, model.drafts)
    const paused = capturePaused(h.props, h.reads.decisionSession)

    return h.div.class('question-area').children(
      questionFeedback(h, h.props, model, reviewAt, paused),
      h.div
        .class('question-card')
        .attr('aria-busy', `${model.sending}`)
        .on('keydown', digitMessage, { preventDefault: true })
        .children(
          questions.length > 1 && questionTabs(h, questions, model.drafts, model.active),
          h.div
            .class('question-body')
            .children(
              questionFields(
                h,
                h.props,
                { question, draft, active: model.active },
                { sending: model.sending, pointed: model.pointed, docked },
              ),
              questionDecision(
                h,
                h.props,
                { question, draft, index: model.active },
                { sending: model.sending, paused: !h.props.live || paused },
              ),
            ),
          questionActions(h, model, { reviewAt, paused }),
        ),
    )
  },
})

type H = Html.H<typeof QuestionCardMessage.Type>

export const QuestionCard = QuestionCardNoDeps.pipe(
  Component.provide(AnswerThreadQuestion.layer.pipe(Layer.provide(WorkspaceClient.layer))),
)
