import type { ProjectDecisions } from '@harness/contracts/project-decisions'
import { decisionChoice } from '@harness/contracts/question'
import type { Question, QuestionReply } from '@harness/contracts/question'
import { Schema, Struct } from 'effect'

import { DecisionConsent, draftAnswer } from './question-draft.ts'
import type { QuestionDraft } from './question-draft.ts'

type Consent = typeof DecisionConsent.Type

type Context = {
  readonly questions: ReadonlyArray<Question>
  readonly decisions?: ProjectDecisions | null
}

export const replacementTarget = (snapshot: ProjectDecisions, question: Question) =>
  snapshot.decisions.find(({ retired, number }) => !retired && number === question.replaces)

export const decisionCandidate = (
  { decisions: snapshot }: Context,
  question: Question | undefined,
  draft: QuestionDraft | undefined,
): Consent | undefined => {
  if (!snapshot || !question || !draft) {
    return undefined
  }

  const choice = decisionChoice(question, draftAnswer(draft))
  const target = replacementTarget(snapshot, question)

  if (choice === undefined || (question.replaces !== undefined && target === undefined)) {
    return undefined
  }

  return {
    thread: snapshot.thread,
    request: {
      project: snapshot.project,
      version: snapshot.version,
      choice,
      replaces: question.replaces ?? null,
    },
    target: target === undefined ? null : target.choice,
  }
}

export const sameConsent = Schema.toEquivalence(DecisionConsent)

export const decisionNeedingReview = (
  { decisionConsent }: QuestionDraft,
  candidate: Consent | undefined,
) =>
  decisionConsent && (!candidate || !sameConsent(decisionConsent, candidate))
    ? decisionConsent
    : undefined

const needsReview = (context: Context, draft: QuestionDraft, index: number) =>
  decisionNeedingReview(draft, decisionCandidate(context, context.questions[index], draft)) !==
  undefined

export const decisionReviewAt = (context: Context, drafts: ReadonlyArray<QuestionDraft>) =>
  drafts.findIndex((draft, index) => needsReview(context, draft, index))

export const staleDecisions = (
  drafts: ReadonlyArray<QuestionDraft>,
  shouldInvalidate: (draft: QuestionDraft, index: number) => boolean = () => true,
) =>
  drafts.map((draft, index) => {
    const { decisionConsent } = draft

    return decisionConsent && !decisionConsent.stale && shouldInvalidate(draft, index)
      ? { ...draft, decisionConsent: { ...decisionConsent, stale: true as const } }
      : draft
  })

export const reconciledDecisions = (context: Context, drafts: ReadonlyArray<QuestionDraft>) =>
  staleDecisions(drafts, (draft, index) => needsReview(context, draft, index))

export const clearedDecision = (draft: QuestionDraft) => Struct.omit(draft, ['decisionConsent'])

export const withDecisionConsent = (
  drafts: ReadonlyArray<QuestionDraft>,
  index: number,
  consent?: Consent,
) =>
  drafts.map((draft, at) => {
    if (at !== index) {
      return draft
    }

    return consent ? { ...draft, decisionConsent: consent } : clearedDecision(draft)
  })

export const decisionCount = (drafts: ReadonlyArray<QuestionDraft>) =>
  drafts.filter(({ decisionConsent }) => decisionConsent !== undefined).length

export const confirmedReply = (
  reply: QuestionReply,
  drafts: ReadonlyArray<QuestionDraft>,
): QuestionReply =>
  reply._tag === 'Dismissed'
    ? reply
    : {
        ...reply,
        answers: reply.answers.map((answer, index) => {
          const saveDecision = drafts[index]?.decisionConsent?.request

          return saveDecision === undefined ? answer : { ...answer, saveDecision }
        }),
      }
