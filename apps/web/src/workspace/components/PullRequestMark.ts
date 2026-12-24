import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { badgeDot, badgeLabel, badgeStack, badgeStatus, stateIcons } from '../pull-request-label.ts'
import { titleParts } from '../pull-request-title.ts'

export const pullRequestTitle = <M>(h: Html.H<M>, title: string) => {
  const { lead, rest } = titleParts(title)

  return [lead !== '' && h.span.class('title-prefix').children(lead), rest]
}

export const pullRequestState = <M>(h: Html.H<M>, state: PullRequestBadge['state']) =>
  h.span.class('pull-request-state').attr('data-state', state).children(icon(h, stateIcons[state]))

const marks = <M>(h: Html.H<M>, badge: PullRequestBadge) => {
  const stack = badgeStack(badge)
  const dot = badgeDot(badge)

  return [
    pullRequestState(h, badge.state),
    stack !== undefined &&
      h.span.class('pull-request-count').attr('aria-hidden', 'true').children(stack),
    dot !== null &&
      h.span.class('pull-request-dot').attrs({ 'data-attention': dot, 'aria-hidden': 'true' }),
  ]
}

export const rowPullRequest = <M>(h: Html.H<M>, badge: PullRequestBadge, numbered = false) => {
  const [state, ...rest] = marks(h, badge)

  return h.span
    .class('row-pull-request')
    .children(
      state,
      numbered &&
        h.span
          .class('row-pull-request-number')
          .attr('aria-hidden', 'true')
          .children(`#${badge.number}`),
      ...rest,
      h.span.class('visually-hidden').children(badgeLabel(badge)),
    )
}

export const composerPullRequest = <M>(h: Html.H<M>, badge: PullRequestBadge, opened: M) => {
  const stack = badgeStack(badge)
  const { tone, text } = badgeStatus(badge)

  return h.button
    .class('worker-badge pull-request-badge')
    .attrs({
      type: 'button',
      'aria-label': `Open pull request #${badge.number}: ${text}`,
    })
    .on('click', opened)
    .children(
      pullRequestState(h, badge.state),
      h.span.class('pull-request-number').children(`#${badge.number}`),
      stack !== undefined && h.span.class('pull-request-count').children(stack),
      h.span.class('page-dot').attrs({ 'data-tone': tone, 'aria-hidden': 'true' }),
      h.span.children(text),
    )
}

export const titlePullRequest = <M>(h: Html.H<M>, badge: PullRequestBadge, opened: M) => {
  const label = `Open environment: ${badgeLabel(badge)}`

  const [state, ...rest] = marks(h, badge)

  return h.button
    .class(`title-pull-request ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
    .attrs({ type: 'button', 'aria-label': label, title: label })
    .on('click', opened)
    .children(state, h.span.attr('aria-hidden', 'true').children(`#${badge.number}`), ...rest)
}
