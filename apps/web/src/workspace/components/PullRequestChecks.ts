import type { PullRequest, PullRequestCheck } from '@harness/contracts/pull-request'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { acceptsRequest } from '../pull-request-action.ts'
import {
  checkCounts,
  checkKind,
  checkLook,
  checkTally,
  needsAttention,
  rankedChecks,
} from '../pull-request-checks.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { elapsedText } from '../work-summary.ts'
import { outbound } from './ExternalLink.ts'

const checkState = <M>(h: Html.H<M>, check: PullRequestCheck) => {
  const look = checkLook(check)

  return h.span.class('page-tone').attr('data-tone', look.tone).children(icon(h, look.icon))
}

const checkName = <M>(h: Html.H<M>, { name, url }: PullRequestCheck) =>
  url === null
    ? h.span.class('check-name truncate').attr('title', name).children(name)
    : h.a
        .class('check-name truncate')
        .attrs({ ...outbound, href: url, title: name })
        .children(name)

const checkResult = <M>(h: Html.H<M>, check: PullRequestCheck) => {
  const kind = checkKind(check)

  if (kind !== 'Failing' && kind !== 'Passing') {
    return h.span.class('check-result').children(checkLook(check).label)
  }

  return (
    check.seconds !== undefined &&
    h.span.class('check-duration').children(elapsedText(check.seconds * 1000))
  )
}

const checkRow = <M>(
  h: Html.H<M>,
  check: PullRequestCheck,
  index: number,
  fix?: (check: PullRequestCheck) => View.Input<M>,
) => {
  const kind = checkKind(check)

  return h.li
    .key(`${index}-${check.name}`)
    .children(
      checkState(h, check),
      (kind === 'Failing' || kind === 'Passing') &&
        h.span.class('visually-hidden').children(`${checkLook(check).label}: `),
      checkName(h, check),
      kind === 'Failing' &&
        check.summary !== undefined &&
        h.span.class('check-summary truncate').attr('title', check.summary).children(check.summary),
      fix?.(check),
      checkResult(h, check),
    )
}

const checkBar = <M>(h: Html.H<M>, ranked: ReadonlyArray<PullRequestCheck>) =>
  h.span
    .class('check-bar')
    .attr('aria-hidden', 'true')
    .children(
      ranked.map((check, index) =>
        h.span.key(String(index)).attr('data-tone', checkLook(check).tone),
      ),
    )

const tally = <M>(h: Html.H<M>, checkRuns: ReadonlyArray<PullRequestCheck>) =>
  h.span
    .class('page-tally truncate')
    .children(
      checkRuns.length === 0
        ? 'None'
        : checkTally(checkRuns).map(({ tone, text }) =>
            h.span.key(text).attr('data-tone', tone).children(text),
          ),
    )

const fixButton =
  <M>(h: Html.H<M>, { key, linked, live, current }: PageView, actions: PageActions<M>) =>
  (check: PullRequestCheck) =>
    acceptsRequest('Checks', linked) &&
    checkKind(check) === 'Failing' &&
    check.id !== undefined &&
    h.button
      .class(buttonClass({ variant: 'secondary', size: 'xs' }))
      .attrs({ type: 'button', 'aria-label': `Fix ${check.name}` })
      .disabled(!live || !current)
      .on('click', actions.fixed(key, check.id))
      .children('Fix')

export const checksBlock = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { checkRuns } = view.linked.pullRequest
  const ranked = rankedChecks(checkRuns)
  const attention = ranked.filter(needsAttention)
  const settled = ranked.length - attention.length
  const open = view.page.checks
  const rows = open ? ranked : attention
  const fix = fixButton(h, view, actions)
  const label = h.span.class('page-block-label').children('Checks')

  return h.section
    .key('checks')
    .class('page-block')
    .attr('aria-label', 'Checks')
    .children(
      settled === 0
        ? h.div.class('page-block-heading').children(label, tally(h, checkRuns))
        : h.button
            .class('page-block-heading page-block-toggle')
            .attrs({ type: 'button', 'aria-expanded': `${open}` })
            .on('click', actions.toggledChecks(!open))
            .children(label, tally(h, checkRuns), icon(h, 'chevronRight')),
      ranked.length > 0 && checkBar(h, ranked),
      rows.length > 0 &&
        h.ul
          .class('check-list')
          .children(rows.map((check, index) => checkRow(h, check, index, fix))),
      attention.length > 0 &&
        settled > 0 &&
        h.button
          .class(`page-more ${buttonClass({ variant: 'ghost', size: 'xs' })}`)
          .attr('type', 'button')
          .on('click', actions.toggledChecks(!open))
          .children(open ? 'Show fewer' : `Show ${settled} more`),
    )
}

export const pullRequestChecks = <M>(h: Html.H<M>, pullRequest: PullRequest) => {
  const { number, checkRuns } = pullRequest
  const ranked = rankedChecks(checkRuns)
  const [worst] = ranked

  if (worst === undefined) {
    return h.p.class('environment-note').children('No checks')
  }

  const { ran, passed } = checkCounts(pullRequest)

  return h.details
    .key(`checks-${number}`)
    .class('environment-disclosure pull-request-checks')
    .children(
      h.summary.children(
        checkState(h, worst),
        h.span.children(ran === 0 ? `${checkRuns.length} skipped` : `${passed} of ${ran} passed`),
        icon(h, 'chevronRight'),
      ),
      h.ul.class('check-list').children(ranked.map((check, index) => checkRow(h, check, index))),
    )
}
