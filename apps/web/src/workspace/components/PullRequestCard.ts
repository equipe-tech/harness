import { activePullRequest, blockingLayer } from '@harness/contracts/pull-request'
import type { LinkedPullRequest } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import type { PullRequestAction } from '../pull-request-action.ts'
import { stateNames } from '../pull-request-label.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import { requestFor } from '../pull-request-view.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'
import { outbound } from './ExternalLink.ts'
import { pullRequestChecks } from './PullRequestChecks.ts'
import { pullRequestState } from './PullRequestMark.ts'
import { menuChoices, pullRequestMenu } from './PullRequestMenu.ts'

const reviewNames = {
  None: undefined,
  Required: 'Review required',
  ChangesRequested: 'Changes requested',
  Approved: 'Approved',
}

const facts = (linked: LinkedPullRequest) => {
  const { pullRequest, restack } = linked
  const { review, unresolved, merge, base } = pullRequest
  const blocker = blockingLayer(pullRequest)

  if (!activePullRequest(pullRequest)) {
    return []
  }

  return [
    [
      reviewNames[review],
      unresolved > 0 && `${unresolved} unresolved ${unresolved === 1 ? 'comment' : 'comments'}`,
    ]
      .filter(Boolean)
      .join(' · '),
    merge === 'Conflict' && `Has conflicts with ${base}`,
    merge === 'Behind' && `Behind ${base}`,
    blocker !== undefined && `Blocked by #${blocker.number}`,
    restack === 'BelowMerged' && 'A layer below was merged',
    restack === 'BelowMoved' && 'A layer below moved',
  ].filter((fact) => typeof fact === 'string' && fact !== '')
}

export const pullRequestCard = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  linked: LinkedPullRequest,
  extra: ReadonlyArray<PullRequestAction>,
  actions: PullRequestActions<M>,
) => {
  const { pullRequest } = linked
  const { number, title, url, state, base, additions, deletions } = pullRequest

  const failed = (['Ready', 'Merge', 'Unlink', 'Refresh'] as const)
    .map((kind) => requestFor(view, pullRequestKey(pullRequest), kind))
    .find((request) => request?.status === 'Failed')

  return h.div
    .key(`pull-request-${pullRequestKey(pullRequest)}`)
    .class('pull-request-card')
    .children(
      h.div.class('pull-request-heading').children(
        pullRequestState(h, state),
        h.a
          .class('pull-request-title')
          .attrs({ ...outbound, href: url, title })
          .children(title),
        pullRequestMenu(h, view, pullRequest, menuChoices(view, linked, extra, actions), actions),
      ),
      h.p
        .class('environment-note pull-request-meta')
        .children(
          h.span.children(`#${number} · ${stateNames[state]} · into ${base}`),
          h.span.class('diff-added').children(`+${additions}`),
          h.span.class('diff-removed').children(`-${deletions}`),
        ),
      pullRequestChecks(h, pullRequest),
      facts(linked).map((fact) => h.p.key(String(fact)).class('environment-note').children(fact)),
      failed !== undefined &&
        h.p.class('environment-alert').attr('role', 'alert').children(failed.detail),
    )
}
