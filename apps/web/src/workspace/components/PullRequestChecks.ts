import type { PullRequest, PullRequestCheck } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { outbound } from './ExternalLink.ts'

const checkStates: Record<
  PullRequestCheck['state'],
  { readonly rank: number; readonly icon: IconName; readonly label: string }
> = {
  Failing: { rank: 0, icon: 'remove', label: 'Failed' },
  Pending: { rank: 1, icon: 'circle', label: 'Running' },
  Passing: { rank: 2, icon: 'circleCheck', label: 'Passed' },
  Skipped: { rank: 3, icon: 'issueNotPlanned', label: 'Skipped' },
}

const checkName = <M>(h: Html.H<M>, { name, url }: PullRequestCheck) =>
  url === null
    ? h.span.class('truncate').attr('title', name).children(name)
    : h.a
        .class('check-link truncate')
        .attrs({ ...outbound, href: url, title: name })
        .children(name)

export const pullRequestChecks = <M>(h: Html.H<M>, { number, checkRuns }: PullRequest) => {
  const ran = checkRuns.filter(({ state }) => state !== 'Skipped')

  if (checkRuns.length === 0) {
    return h.p.class('environment-note').children('No checks')
  }

  const passed = ran.filter(({ state }) => state === 'Passing').length

  const worst = ran.some(({ state }) => state === 'Failing')
    ? 'Failing'
    : ran.some(({ state }) => state === 'Pending')
      ? 'Pending'
      : 'Passing'

  const rows = checkRuns.toSorted((a, b) => checkStates[a.state].rank - checkStates[b.state].rank)

  return h.details
    .key(`checks-${number}`)
    .class('environment-disclosure')
    .children(
      h.summary.children(
        icon(h, 'chevronRight'),
        h.span
          .class('check-state')
          .attr('data-check', worst)
          .children(icon(h, checkStates[worst].icon)),
        h.span.children(
          ran.length === 0 ? `${checkRuns.length} skipped` : `${passed} of ${ran.length} passed`,
        ),
      ),
      h.ul
        .class('check-list')
        .children(
          rows.map((check, index) =>
            h.li
              .key(`${index}-${check.name}`)
              .children(
                h.span
                  .class('check-state')
                  .attr('data-check', check.state)
                  .children(icon(h, checkStates[check.state].icon)),
                h.span.class('visually-hidden').children(`${checkStates[check.state].label}: `),
                checkName(h, check),
              ),
          ),
        ),
    )
}
