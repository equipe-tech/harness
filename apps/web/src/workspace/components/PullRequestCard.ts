import { activePullRequest, blockingLayer } from '@harness/contracts/pull-request'
import type { LinkedPullRequest, PullRequest } from '@harness/contracts/pull-request'
import type { Scope } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { waitingForReview } from '../pull-request-action.ts'
import type { PullRequestAction } from '../pull-request-action.ts'
import { stateNames } from '../pull-request-label.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import type { Tone } from '../pull-request-verdict.ts'
import { requestFor } from '../pull-request-view.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'
import { outbound } from './ExternalLink.ts'
import { pullRequestChecks } from './PullRequestChecks.ts'
import { pullRequestState, pullRequestTitle } from './PullRequestMark.ts'
import { menuChoices, pullRequestMenu } from './PullRequestMenu.ts'
import { stackRail } from './PullRequestStackList.ts'

const reviewNames = {
  None: undefined,
  Required: 'Review required',
  ChangesRequested: 'Changes requested',
  Approved: 'Approved',
}

type CardFact = { readonly tone: Tone; readonly text: string }

const reviewTones = {
  None: 'Quiet',
  Required: 'Waiting',
  ChangesRequested: 'Waiting',
  Approved: 'Ready',
} as const

const reviewFact = (
  { review, unresolved }: PullRequest,
  waiting: string | undefined,
): CardFact | undefined => {
  const text = [
    review === 'Required' && waiting === waitingForReview ? undefined : reviewNames[review],
    unresolved > 0 && `${unresolved} unresolved ${unresolved === 1 ? 'comment' : 'comments'}`,
  ]
    .filter(Boolean)
    .join(' · ')

  return text === '' ? undefined : { tone: unresolved > 0 ? 'Waiting' : reviewTones[review], text }
}

const mergeFacts = ({ merge, base }: PullRequest): CardFact | undefined => {
  if (merge === 'Conflict') {
    return { tone: 'Failed', text: `Has conflicts with ${base}` }
  }

  return merge === 'Behind' ? { tone: 'Waiting', text: `Behind ${base}` } : undefined
}

const restackTexts = {
  BelowMerged: 'A layer below was merged',
  BelowMoved: 'A layer below moved',
}

const facts = (
  { pullRequest, restack }: LinkedPullRequest,
  waiting: string | undefined,
): ReadonlyArray<CardFact> => {
  if (!activePullRequest(pullRequest)) {
    return []
  }

  const blocker = blockingLayer(pullRequest)

  return [
    restack === null ? undefined : { tone: 'Progress' as const, text: restackTexts[restack] },
    mergeFacts(pullRequest),
    blocker && { tone: 'Failed' as const, text: `Blocked by #${blocker.number}` },
    reviewFact(pullRequest, waiting),
    waiting === undefined ? undefined : { tone: 'Quiet' as const, text: waiting },
  ].filter((fact) => fact !== undefined)
}

const factLine = <M>(h: Html.H<M>, shown: ReadonlyArray<CardFact>) =>
  shown.length > 0 &&
  h.p
    .key('facts')
    .class('environment-note pull-request-facts')
    .children(
      shown.map(({ tone, text }, index) =>
        h.span
          .key(text)
          .attr('data-tone', index === 0 ? tone : undefined)
          .children(text),
      ),
    )

const placeText = ({ current, pullRequest }: LinkedPullRequest) => {
  const { branch, base, stack } = pullRequest

  if (!current) {
    return `${branch} into ${base}`
  }

  return stack !== null && stack.layers.length > 1 ? undefined : `into ${base}`
}

type CardAction<M> = {
  readonly waiting: string | undefined
  readonly control: View.Input<M, Scope.Scope>
}

export const pullRequestCard = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  linked: LinkedPullRequest,
  extra: ReadonlyArray<PullRequestAction>,
  actions: PullRequestActions<M>,
  action?: CardAction<M>,
) => {
  const { pullRequest } = linked
  const { owner, name, number, title, url, state, stack, additions, deletions } = pullRequest
  const place = placeText(linked)

  const failed = (['Ready', 'Merge', 'Unlink', 'Refresh'] as const)
    .map((kind) => requestFor(view, pullRequestKey(pullRequest), kind))
    .find((request) => request?.status === 'Failed')

  const current = [
    h.div
      .key('heading')
      .class('pull-request-heading')
      .children(
        pullRequestState(h, state),
        h.button
          .class('pull-request-title')
          .attrs({ type: 'button', title })
          .on('click', actions.opened({ owner, name, number }))
          .children(pullRequestTitle(h, title)),
        pullRequestMenu(h, view, pullRequest, menuChoices(view, linked, extra, actions), actions),
      ),
    h.div
      .key('details')
      .class('pull-request-details')
      .children(
        h.p.class('environment-note pull-request-meta').children(
          h.a
            .class('pull-request-number')
            .attrs({ ...outbound, href: url, title: 'Open on GitHub' })
            .children(`#${number}`),
          state !== 'Open' && h.span.children(stateNames[state]),
          place !== undefined && h.span.class('truncate').attr('title', place).children(place),
          h.span.class('diff-added').children(`+${additions}`),
          h.span.class('diff-removed').children(`−${deletions}`),
        ),
        factLine(h, facts(linked, action?.waiting)),
        pullRequestChecks(h, pullRequest),
        failed !== undefined &&
          h.p.class('environment-alert').attr('role', 'alert').children(failed.detail),
        action?.control,
      ),
  ]

  return h.div
    .key(`pull-request-${pullRequestKey(pullRequest)}`)
    .class('pull-request-card')
    .children(
      stack !== null && stack.layers.length > 1
        ? stackRail(h, linked, stack, current, actions)
        : current,
    )
}
