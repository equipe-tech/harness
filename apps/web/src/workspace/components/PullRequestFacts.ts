import type { PullRequestCheck } from '@harness/contracts/pull-request'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { counted } from '../count-label.ts'
import { mergeFact } from '../pull-request-facts.ts'
import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { checksLabel } from '../pull-request-verdict.ts'
import { checkBar, checkRows, checkStates, worstCheck } from './PullRequestChecks.ts'
import { requestReview } from './PullRequestControls.ts'

type Fact<M> = {
  readonly label: string
  readonly value: View.Input<M>
  readonly extra?: View.Input<M>
  readonly content?: View.Input<M> | false
}

const fact = <M>(h: Html.H<M>, wide: boolean, { label, value, extra, content }: Fact<M>) => {
  if (wide) {
    return h.section
      .key(label)
      .class('page-fact')
      .attr('aria-label', label)
      .children(
        h.div.class('page-fact-heading').children(h.h3.children(label), extra),
        content ? content : h.div.class('page-fact-value').children(value),
      )
  }

  const row = [
    h.span.class('page-fact-label').children(label),
    h.span.class('page-fact-value').children(value),
  ]

  return content
    ? h.details
        .key(label)
        .class('page-fact')
        .children(h.summary.children(...row, icon(h, 'chevronRight')), content, extra)
    : h.div
        .key(label)
        .class('page-fact')
        .children(h.div.class('page-fact-row').children(...row, extra))
}

const toned = <M>(h: Html.H<M>, tone: string, name: IconName, text: string) => [
  h.span.class('page-tone').attr('data-tone', tone).children(icon(h, name)),
  h.span.class('truncate').children(text),
]

const reviewNames = {
  Approved: 'Approved',
  ChangesRequested: 'Changes requested',
  Requested: 'Requested',
}

const reviewTones = { Approved: 'Ready', ChangesRequested: 'Waiting', Requested: 'Quiet' }

const reviewerList = <M>(h: Html.H<M>, { detail }: PageView) => {
  const reviewers = detail?.reviewers ?? []

  return (
    reviewers.length > 0 &&
    h.ul
      .class('page-reviewers')
      .children(
        reviewers.map(({ name, state }) =>
          h.li
            .key(name)
            .children(
              initial(h, name),
              h.span.class('truncate').children(name),
              h.span
                .class('page-tone')
                .attr('data-tone', reviewTones[state])
                .children(reviewNames[state]),
            ),
        ),
      )
  )
}

export const initial = <M>(h: Html.H<M>, name: string) =>
  h.span.class('page-initial').attr('aria-hidden', 'true').children(name.slice(0, 1).toUpperCase())

const reviewSummary = ({ detail, linked }: PageView) => {
  const [first, ...others] = detail?.reviewers ?? []

  if (first === undefined) {
    return linked.pullRequest.review === 'Required' ? 'Review required' : 'No reviews'
  }

  return others.length === 0
    ? `${first.name} ${reviewNames[first.state].toLowerCase()}`
    : counted(others.length + 1, 'reviewer')
}

const commentSummary = ({ detail, linked }: PageView) => {
  if (detail === null) {
    return counted(linked.pullRequest.unresolved, 'open conversation')
  }

  const open = detail.openConversations

  return `${counted(detail.comments, 'comment')}${open > 0 ? `, ${open} open` : ''}`
}

const checkTones: Record<PullRequestCheck['state'], string> = {
  Passing: 'Ready',
  Pending: 'Running',
  Failing: 'Failed',
  Skipped: 'Quiet',
}

export const pullRequestFacts = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { linked, wide } = view
  const { checkRuns, changedFiles, additions, deletions } = linked.pullRequest
  const merge = mergeFact(linked)
  const worst = worstCheck(checkRuns)
  const label = checksLabel(linked.pullRequest)

  return h.div
    .class('page-facts')
    .attr('data-wide', wide ? '' : undefined)
    .children(
      merge &&
        fact(h, wide, {
          label: 'Merge status',
          value: toned(h, merge.tone, merge.icon, merge.text),
        }),
      fact(h, wide, {
        label:
          wide && checkRuns.length > 0
            ? `Checks · ${label.toLowerCase().replace(/ checks? /u, ' ')}`
            : 'Checks',
        value: [
          ...toned(h, checkTones[worst], checkStates[worst].icon, label),
          checkRuns.length > 0 && checkBar(h, checkRuns),
        ],
        content: checkRuns.length > 0 && checkRows(h, checkRuns),
      }),
      fact(h, wide, {
        label: 'Changes',
        value: [
          h.span.children(counted(changedFiles, 'file')),
          h.span.class('diff-added').children(`+${additions}`),
          h.span.class('diff-removed').children(`−${deletions}`),
        ],
        extra: h.button
          .class(buttonClass({ variant: 'ghost', size: 'xs' }))
          .attrs({ type: 'button', 'aria-label': 'View changes' })
          .on('click', actions.openedChanges)
          .children('View'),
      }),
      fact(h, wide, {
        label: 'Reviews',
        value: h.span.class('truncate').children(reviewSummary(view)),
        extra:
          (linked.pullRequest.state === 'Open' || linked.pullRequest.state === 'Draft') &&
          requestReview(
            h,
            view,
            'Reviewers',
            { label: 'Request', look: buttonClass({ variant: 'ghost', size: 'xs' }) },
            actions,
          ),
        content: reviewerList(h, view),
      }),
      fact(h, wide, {
        label: 'Comments',
        value: h.span.class('truncate').children(commentSummary(view)),
      }),
    )
}
