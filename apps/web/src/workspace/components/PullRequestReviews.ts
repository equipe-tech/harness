import { activePullRequest } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { reviewerRows } from '../pull-request-reviewers.ts'
import { pullRequestAvatar } from './PullRequestAvatar.ts'
import { requestReview } from './PullRequestControls.ts'

type ReviewerRow = ReturnType<typeof reviewerRows>[number]

const reviewLooks: Record<
  ReviewerRow['state'],
  { readonly icon: IconName; readonly tone: string; readonly text: string }
> = {
  Approved: { icon: 'circleCheck', tone: 'Ready', text: 'Approved' },
  ChangesRequested: { icon: 'alert', tone: 'Waiting', text: 'Changes requested' },
  Requested: { icon: 'circle', tone: 'Quiet', text: 'Requested' },
}

const reviewerRow = <M>(
  h: Html.H<M>,
  { detail }: PageView,
  { name, state, outdated, teamAvatar }: ReviewerRow,
) => {
  const look = reviewLooks[state]
  const avatars = teamAvatar === undefined ? detail?.avatars : { [name]: teamAvatar }

  return h.li
    .key(name)
    .class('page-reviewer')
    .attr('data-outdated', outdated ? '' : undefined)
    .children(
      pullRequestAvatar(h, avatars, name),
      h.span.class('page-author truncate').children(name),
      h.span
        .class('page-review')
        .attr('data-tone', outdated ? 'Quiet' : look.tone)
        .children(
          icon(h, look.icon),
          h.span.children(outdated ? `${look.text} · older commit` : look.text),
        ),
    )
}

export const reviewsBlock = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { detail, linked } = view
  const reviewers = detail === null ? [] : reviewerRows(detail)
  const active = activePullRequest(linked.pullRequest)
  const missing = linked.pullRequest.review === 'Required' ? 'Required' : 'None yet'

  return h.section
    .key('reviews')
    .class('page-block')
    .attr('aria-label', 'Reviews')
    .children(
      h.div
        .class('page-block-heading')
        .children(
          h.span.class('page-block-label').children('Reviews'),
          reviewers.length === 0 && h.span.class('page-tally').children(active ? missing : 'None'),
          active &&
            requestReview(
              h,
              view,
              'Reviewers',
              { label: 'Request', look: buttonClass({ variant: 'ghost', size: 'xs' }) },
              actions,
            ),
        ),
      reviewers.length > 0 &&
        h.ul.class('page-reviewers').children(reviewers.map((row) => reviewerRow(h, view, row))),
    )
}
