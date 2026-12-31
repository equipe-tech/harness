import type { Question } from '@harness/contracts/question'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import { decisionCount } from '../question-decision.ts'
import { answeredAt, draftedReply, repeatableSubmission } from '../question-draft.ts'
import type { AnswerDraft, DecisionSubmission } from '../question-draft.ts'
import { freshInputId, QuestionCardMessage } from './question-card-message.ts'

type H = Html.H<typeof QuestionCardMessage.Type> & {
  readonly props: {
    readonly questions: ReadonlyArray<Question>
    readonly live: boolean
    readonly next?: string
  }
}

type State = Omit<AnswerDraft, 'submission'> & {
  readonly submission: typeof DecisionSubmission.Type | null
  readonly sending: boolean
  readonly decisionFailure: 'Conflict' | 'Uncertain' | null
}

const primaryLabel = (last: boolean, answered: boolean, saves: number) => {
  if (!last) {
    return answered ? 'Next' : 'Skip'
  }

  if (saves === 0) {
    return 'Submit'
  }

  return saves === 1 ? 'Submit and save 1 decision' : `Submit and save ${saves} decisions`
}

const dismissAction = (h: H, { sending, dismissed }: State) => {
  const busy = sending && dismissed

  return h.button
    .class(buttonClass({ variant: 'ghost' }))
    .attrs({ type: 'button', 'aria-busy': `${busy}` })
    .disabled(!h.props.live || sending)
    .on('click', () => QuestionCardMessage.PressedDismiss({ newInputId: freshInputId() }))
    .children(busy ? 'Dismissing…' : 'Dismiss')
}

const answerOnly = (h: H, disabled: boolean) =>
  h.button
    .class(buttonClass({ variant: 'secondary' }))
    .attr('type', 'button')
    .disabled(disabled)
    .on('click', () => QuestionCardMessage.PressedAnswerOnly({ newInputId: freshInputId() }))
    .children('Submit answers only')

type Actions = {
  readonly last: boolean
  readonly saves: number
  readonly reviewAt: number
  readonly paused: boolean
  readonly canSubmit: boolean
  readonly repeats: boolean
}

const primaryDisabled = (
  review: boolean,
  sending: boolean,
  { last, canSubmit, paused, repeats }: Actions,
) => (review ? sending : last && (!canSubmit || (paused && !repeats)))

const submissionLabel = ({ last, saves, reviewAt, repeats }: Actions, answered: boolean) =>
  last && repeats && reviewAt >= 0 ? 'Retry submission' : primaryLabel(last, answered, saves)

const primaryAction = (h: H, model: State, actions: Actions) => {
  const { last, reviewAt, repeats } = actions
  const pending = last && model.sending && !model.dismissed
  const review = last && !repeats && reviewAt >= 0

  if (review && reviewAt === model.active && !pending) {
    return undefined
  }

  const label = review
    ? 'Review decisions'
    : submissionLabel(actions, answeredAt(model.drafts, model.active))

  return h.button
    .class(buttonClass({}))
    .attrs({ type: 'button', 'aria-busy': `${pending}` })
    .disabled(primaryDisabled(review, model.sending, actions))
    .on('click', () => QuestionCardMessage.PressedPrimary({ newInputId: freshInputId() }))
    .children(pending ? 'Submitting…' : label)
}

const offersAnswerOnly = ({ last, saves, reviewAt, paused }: Actions, failed: boolean) =>
  last && saves > 0 && (reviewAt >= 0 || paused || failed)

export const questionActions = (
  h: H,
  model: State,
  { reviewAt, paused }: Pick<Actions, 'reviewAt' | 'paused'>,
) => {
  const { live, next, questions } = h.props
  const last = model.active === questions.length - 1
  const saves = decisionCount(model.drafts)
  const canSubmit = live && !model.sending && draftedReply(questions, model.drafts) !== undefined
  const repeats = repeatableSubmission(model) !== undefined
  const actions = { last, saves, reviewAt, paused: saves > 0 && paused, canSubmit, repeats }
  const fallback = offersAnswerOnly(actions, model.decisionFailure === 'Uncertain')

  return h.div
    .class('question-actions', saves > 0 && 'question-actions-with-decisions')
    .children(
      next !== undefined && h.span.class('question-next').children(`Next: ${next}`),
      dismissAction(h, model),
      fallback && answerOnly(h, !canSubmit),
      primaryAction(h, model, actions),
    )
}
