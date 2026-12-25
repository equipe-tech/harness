import { activePullRequest } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { counted } from '../count-label.ts'
import { acceptsRequest } from '../pull-request-action.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'

const branchState = ({ linked, detail }: PageView) => {
  const { pullRequest } = linked
  const { merge, base } = pullRequest
  const behind = detail?.behindBy ?? 0

  if (!activePullRequest(pullRequest)) {
    return undefined
  }

  if (merge === 'Conflict') {
    return { tone: 'Failed', text: `Conflicts with ${base}`, update: false }
  }

  return merge === 'Behind' || behind > 0
    ? {
        tone: merge === 'Behind' ? 'Waiting' : 'Quiet',
        text: behind === 0 ? `Behind ${base}` : `${counted(behind, 'commit')} behind ${base}`,
        update: true,
      }
    : undefined
}

const updates = ({ linked, verdict }: PageView) =>
  acceptsRequest('Update', linked) &&
  !verdict.steps.some(({ step }) => step._tag === 'Agent' && step.action === 'Update')

export const branchBlock = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const state = branchState(view)

  return (
    state &&
    h.section
      .key('branch')
      .class('page-block')
      .attr('aria-label', 'Branch')
      .children(
        h.div.class('page-block-heading').children(
          h.span.class('page-block-label').children('Branch'),
          h.span
            .class('page-review')
            .attr('data-tone', state.tone)
            .children(icon(h, 'alert'), h.span.class('truncate').children(state.text)),
          state.update &&
            updates(view) &&
            h.button
              .class(buttonClass({ variant: 'ghost', size: 'xs' }))
              .attrs({ type: 'button', 'aria-busy': `${view.asking('Update')}` })
              .disabled(!view.live || !view.current || view.asking('Update'))
              .on('click', actions.base.asked('Update', view.key))
              .children('Update branch'),
        ),
      )
  )
}
