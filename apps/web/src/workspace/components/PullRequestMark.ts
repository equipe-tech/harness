import type { PullRequestBadge } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { namedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'

import { badgeLabel, badgeStack, stateMark, statusLook } from '../pull-request-label.ts'
import { titleParts } from '../pull-request-title.ts'

export const pullRequestTitle = <M>(h: Html.H<M>, title: string) => {
  const { lead, rest } = titleParts(title)

  return [lead !== '' && h.span.class('title-prefix').children(lead), rest]
}

export const pullRequestState = <M>(
  h: Html.H<M>,
  { icon: name, tone }: Pick<ReturnType<typeof stateMark>, 'icon' | 'tone'>,
) => h.span.class('pull-request-state').attr('data-tone', tone).children(icon(h, name))

const marks = <M>(h: Html.H<M>, badge: PullRequestBadge) => {
  const stack = badgeStack(badge)
  const { tone, dot } = statusLook(badge.status)

  return [
    pullRequestState(h, stateMark(badge.state, badge.status)),
    stack !== undefined &&
      h.span.class('pull-request-count').attr('aria-hidden', 'true').children(stack),
    dot !== null && h.span.class('page-dot').attrs({ 'data-tone': tone, 'aria-hidden': 'true' }),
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
  const { tone, text, dot } = statusLook(badge.status)

  if (dot !== 'Attention') {
    return undefined
  }

  return h.button
    .class('worker-badge pull-request-badge')
    .attrs({
      type: 'button',
      'aria-label': `Open pull request #${badge.number}: ${text}${badge.stale ? ', last known state' : ''}`,
    })
    .on('click', opened)
    .children(
      h.span.class('worker-count').children(
        h.span
          .class('page-tone')
          .attr('data-tone', tone)
          .children(icon(h, stateMark(badge.state, badge.status).icon)),
        `#${badge.number} · ${text}`,
      ),
      icon(h, 'chevronRight'),
    )
}

export const titlePullRequest = <M>(h: Html.H<M>, badge: PullRequestBadge, opened: M) => {
  const label = `Open environment: ${badgeLabel(badge)}`

  const [state, ...rest] = marks(h, badge)

  return h.button
    .class(`title-pull-request ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
    .attrs({ type: 'button', ...namedHint(label) })
    .on('click', opened)
    .children(state, h.span.attr('aria-hidden', 'true').children(`#${badge.number}`), ...rest)
}
