import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import { decisionChoice, isAnswered } from '@harness/contracts/question'
import type { Question } from '@harness/contracts/question'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'

import {
  decisionCandidate,
  decisionCount,
  decisionNeedingReview,
  replacementTarget,
} from '../question-decision.ts'
import { draftAnswer } from '../question-draft.ts'
import type { QuestionDraft } from '../question-draft.ts'
import { QuestionCardMessage } from './question-card-message.ts'

type H = Html.H<typeof QuestionCardMessage.Type>

type Context = Parameters<typeof decisionCandidate>[0]

type Consent = NonNullable<ReturnType<typeof decisionCandidate>>

const decisionCheckbox = (
  h: H,
  index: number,
  consent: Consent,
  checked: boolean,
  disabled: boolean,
) =>
  h.label.class('question-decision-toggle').children(
    h.input
      .attrs({ type: 'checkbox', 'aria-describedby': h.id('question-decision-preview') })
      .checked(checked)
      .disabled(disabled)
      .on('change', ({ checked }) =>
        QuestionCardMessage.ToggledDecision({ index, consent, checked }),
      ),
    'Also save as a project decision',
  )

const preview = (h: H, choice: string | undefined, answered: boolean) => {
  if (choice !== undefined) {
    return h.div.children(
      h.p.class('question-hint').children('Text to save'),
      h.blockquote.children(choice),
    )
  }

  return h.p
    .class('question-hint')
    .children(
      answered
        ? 'The decision text exceeds 320 characters.'
        : 'Answer to preview the decision text.',
    )
}

const targetNote = (h: H, question: Question, target: ReturnType<typeof replacementTarget>) => {
  if (target) {
    return h.div.children(
      h.p.class('question-hint').children(`Replaces D${target.number}`),
      h.blockquote.children(target.choice),
    )
  }

  return h.p
    .class('question-hint')
    .children(
      question.replaces === undefined
        ? 'New project decision'
        : `D${question.replaces} is not a standing project decision.`,
    )
}

const decisionPreview = (
  h: H,
  question: Question,
  draft: QuestionDraft,
  snapshot: ProjectDecisions,
) => {
  const answer = draftAnswer(draft)

  return h.div
    .class('question-decision-preview')
    .attr('id', h.id('question-decision-preview'))
    .children(
      targetNote(h, question, replacementTarget(snapshot, question)),
      preview(h, decisionChoice(question, answer), isAnswered(answer)),
    )
}

const reviewConfirmation = (
  h: H,
  index: number,
  consent: Consent,
  sending: boolean,
  canConfirm: boolean,
) => [
  canConfirm && h.p.class('question-hint').children('Confirm again to save this decision.'),
  h.div.children(
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs' }))
      .attr('type', 'button')
      .disabled(sending)
      .on('click', QuestionCardMessage.DiscardedDecision({ index, consent }))
      .children('Discard decision confirmation'),
  ),
]

export const questionDecision = (
  h: H,
  context: Context,
  entry: { readonly question: Question; readonly draft: QuestionDraft; readonly index: number },
  { sending, paused }: { readonly sending: boolean; readonly paused: boolean },
) => {
  const { question, draft, index } = entry
  const snapshot = question.decision ? context.decisions : undefined
  const candidate = decisionCandidate(context, question, draft)
  const pending = decisionNeedingReview(draft, candidate)

  if (!snapshot && !pending) {
    return undefined
  }

  return h.section
    .class('question-decision')
    .attr('aria-label', 'Project decision')
    .children(
      snapshot && decisionPreview(h, question, draft, snapshot),
      candidate &&
        decisionCheckbox(
          h,
          index,
          candidate,
          !pending && !!draft.decisionConsent,
          sending || paused,
        ),
      pending && reviewConfirmation(h, index, pending, sending, candidate !== undefined),
    )
}

export const decisionNotice = (
  {
    decisionFailure,
    sending,
    drafts,
  }: {
    readonly decisionFailure: 'Conflict' | 'Uncertain' | null
    readonly sending: boolean
    readonly drafts: ReadonlyArray<QuestionDraft>
  },
  reviewAt: number,
  paused: boolean,
) => {
  if (decisionFailure === 'Uncertain') {
    return 'Could not confirm whether your answers were sent or your decisions were saved.'
  }

  if (sending) {
    return undefined
  }

  if (reviewAt >= 0) {
    return decisionFailure === 'Conflict'
      ? 'The decision submission was not accepted. Review the decisions or submit answers only.'
      : 'Your decision confirmations need review. Review the decisions or submit answers only.'
  }

  return paused && decisionCount(drafts) > 0
    ? 'Wait for project decisions to refresh, or submit answers only.'
    : undefined
}
