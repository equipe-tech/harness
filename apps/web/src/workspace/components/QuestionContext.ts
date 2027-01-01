import type { ThreadId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { Html } from 'effect/ui/html'

import { proposedText } from '../question-draft.ts'
import { visualPreview } from './VisualPreview.ts'

type Context<M> = {
  readonly id: ThreadId
  readonly team: boolean
  readonly answered?: ((text: string) => M) | undefined
}

export const questionContext = <M>(
  h: Html.H<M>,
  question: Question,
  { id, team, answered }: Context<M>,
) =>
  question.preview !== undefined &&
  visualPreview(
    h,
    id,
    `question-${question.question}`,
    question.preview,
    answered && ((text) => answered(proposedText(question, text))),
    team ? 'Proposal' : 'Thread',
  ).class('question-context')
