import type { ThreadId } from '@harness/contracts/ids'
import type { Question } from '@harness/contracts/question'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'

import { proposedText } from '../question-draft.ts'
import { messageMarkdown } from './MessageMarkdown.ts'
import { visualPreview } from './VisualPreview.ts'

type Context<M> = {
  readonly id: ThreadId
  readonly team: boolean
  readonly answered?: ((text: string) => M) | undefined
}

const foldedContext = <M>(
  h: Html.H<M>,
  id: ThreadId,
  scope: string,
  preview: string,
  fold: number,
) => {
  const details = `${scope}-details`

  return h.div
    .key(scope)
    .class('option-preview question-context question-brief')
    .children(
      messageMarkdown(h, id, scope, preview.slice(0, fold), scope, 'Proposal'),
      h.details
        .class('environment-disclosure')
        .children(
          h.summary.children(
            icon(h, 'chevronRight'),
            h.span.children('Access, usage and full instructions'),
          ),
          messageMarkdown(h, id, details, preview.slice(fold), details, 'Proposal'),
        ),
    )
}

export const questionContext = <M>(
  h: Html.H<M>,
  question: Question,
  { id, team, answered }: Context<M>,
) => {
  const { preview, previewFold } = question
  const scope = `question-${question.question}`

  return (
    preview !== undefined &&
    (team && previewFold !== undefined
      ? foldedContext(h, id, scope, preview, previewFold)
      : visualPreview(
          h,
          id,
          scope,
          preview,
          answered && ((text) => answered(proposedText(question, text))),
          team ? 'Proposal' : 'Thread',
        ).class('question-context'))
  )
}
