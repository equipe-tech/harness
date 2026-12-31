import type { DecisionProposal, ProjectDecisions } from '@harness/contracts/project-decisions'

import { approval, decisionAlternative } from '../decision-index.ts'
import {
  decisionAction,
  decisionFeedback,
  decisionFields,
  DecisionRowMessage,
  editKeys,
  editState,
  staleEdit,
} from './DecisionEditor.ts'
import type { DecisionEdit, DecisionHtml, DecisionSession } from './DecisionEditor.ts'

const prompts: Record<DecisionProposal['operation'], (target: number | null) => string> = {
  Add: () => 'Keep this decision for the project?',
  Replace: (target) => `Replace D${target} with this decision?`,
  Retire: (target) => `Retire D${target}?`,
}

const draft = (h: DecisionHtml, proposal: DecisionProposal, view: ProjectDecisions) => {
  const alternative = decisionAlternative(proposal, view)

  return [
    h.p.class('decision-card-choice').children(proposal.choice),
    alternative && h.p.class('decision-card-note').children(alternative),
    proposal.why !== null && h.p.class('decision-card-note').children(proposal.why),
  ]
}

const reviewActions = (
  h: DecisionHtml,
  proposal: DecisionProposal,
  session: DecisionSession,
  { version }: ProjectDecisions,
) => {
  const busy = session.pending !== null || session.refreshing
  const submit = (dismiss: boolean) => DecisionRowMessage.SubmittedChange({ version, dismiss })
  const edit = DecisionRowMessage.StartedEdit({ retire: false })

  return [
    decisionAction(h, 'Dismiss', submit(true), busy, 'ghost', 'md'),
    proposal.operation !== 'Retire' && decisionAction(h, 'Edit', edit, busy, 'secondary', 'md'),
    decisionAction(h, approval(proposal), submit(false), busy, 'primary', 'md'),
  ]
}

const editActions = (
  h: DecisionHtml,
  proposal: DecisionProposal,
  edit: DecisionEdit,
  { busy, disabled }: ReturnType<typeof editState>,
) => {
  const submit = DecisionRowMessage.SubmittedChange({ version: edit.version, dismiss: false })

  return [
    decisionAction(h, 'Cancel', DecisionRowMessage.CancelledEdit(), busy, 'ghost', 'md'),
    decisionAction(h, approval(proposal), submit, disabled, 'primary', 'md'),
  ]
}

const cardParts = (
  h: DecisionHtml,
  proposal: DecisionProposal,
  session: DecisionSession,
  view: ProjectDecisions,
  edit: DecisionEdit | null,
) => {
  const body = h.div.class('decision-card-body')

  if (!edit) {
    return {
      body: body.children(draft(h, proposal, view)),
      feedback: decisionFeedback(h, proposal, session, edit),
      actions: reviewActions(h, proposal, session, view),
    }
  }

  const state = editState(proposal, edit, session)

  return {
    body: body
      .class('decision-editor')
      .on('keydown', editKeys(state, edit.version), { preventDefault: true })
      .children(decisionFields(h, edit, state.saving)),
    feedback: state.stale ? staleEdit(h) : decisionFeedback(h, proposal, session, edit),
    actions: editActions(h, proposal, edit, state),
  }
}

export const decisionCard = (
  h: DecisionHtml,
  proposal: DecisionProposal,
  session: DecisionSession,
  view: ProjectDecisions,
  edit: DecisionEdit | null,
) => {
  const { body, feedback, actions } = cardParts(h, proposal, session, view, edit)

  return h.section
    .class('question-card decision-card')
    .attrs({
      'aria-label': 'Suggested decision',
      'aria-busy': `${session.pending !== null}`,
    })
    .children(
      h.div
        .class('question-prompt')
        .children(
          h.p.class('question-text').children(prompts[proposal.operation](proposal.target)),
          h.p.class('question-hint').children(`“${proposal.quote}”`),
        ),
      body,
      h.div
        .class('question-actions')
        .children(h.div.class('decision-card-feedback').children(feedback), actions),
    )
}
