import type { PullRequest, PullRequestCheck } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { durationLabel } from '../pull-request-facts.ts'
import { outbound } from './ExternalLink.ts'

export const checkStates: Record<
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

export const worstCheck = (checkRuns: ReadonlyArray<PullRequestCheck>) => {
  const has = (wanted: PullRequestCheck['state']) => checkRuns.some(({ state }) => state === wanted)

  if (has('Failing')) {
    return 'Failing'
  }

  if (has('Pending')) {
    return 'Pending'
  }

  return has('Passing') ? 'Passing' : 'Skipped'
}

const barStates = ['Failing', 'Pending', 'Skipped', 'Passing'] as const

export const checkBar = <M>(h: Html.H<M>, checkRuns: ReadonlyArray<PullRequestCheck>) => {
  const sorted = barStates.flatMap((state) => {
    const start = barStates
      .slice(0, barStates.indexOf(state))
      .reduce((total, before) => total + checkRuns.filter((run) => run.state === before).length, 0)

    const count = checkRuns.filter((run) => run.state === state).length

    return count === 0 ? [] : [{ state, start, count }]
  })

  return h.svg
    .class('check-bar')
    .attrs({
      viewBox: `0 0 ${checkRuns.length} 1`,
      preserveAspectRatio: 'none',
      'aria-hidden': 'true',
    })
    .children(
      sorted.map(({ state, start, count }) =>
        h.rect
          .key(state)
          .attrs({ 'data-check': state, x: String(start), width: String(count), height: '1' }),
      ),
    )
}

export const checkRows = <M>(h: Html.H<M>, checkRuns: ReadonlyArray<PullRequestCheck>) =>
  h.ul
    .class('check-list')
    .children(
      checkRuns
        .toSorted((a, b) => checkStates[a.state].rank - checkStates[b.state].rank)
        .map((check, index) =>
          h.li
            .key(`${index}-${check.name}`)
            .children(
              h.span
                .class('check-state')
                .attr('data-check', check.state)
                .children(icon(h, checkStates[check.state].icon)),
              h.span.class('visually-hidden').children(`${checkStates[check.state].label}: `),
              checkName(h, check),
              check.seconds !== undefined &&
                h.span.class('check-duration').children(durationLabel(check.seconds)),
            ),
        ),
    )

export const pullRequestChecks = <M>(h: Html.H<M>, { number, checkRuns }: PullRequest) => {
  const ran = checkRuns.filter(({ state }) => state !== 'Skipped')

  if (checkRuns.length === 0) {
    return h.p.class('environment-note').children('No checks')
  }

  const passed = ran.filter(({ state }) => state === 'Passing').length

  const worst = worstCheck(checkRuns)

  return h.details
    .key(`checks-${number}`)
    .class('environment-disclosure pull-request-checks')
    .children(
      h.summary.children(
        h.span
          .class('check-state')
          .attr('data-check', worst)
          .children(icon(h, checkStates[worst].icon)),
        h.span.children(
          ran.length === 0 ? `${checkRuns.length} skipped` : `${passed} of ${ran.length} passed`,
        ),
        icon(h, 'chevronRight'),
      ),
      checkRows(h, checkRuns),
    )
}
