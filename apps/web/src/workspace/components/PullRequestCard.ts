import { activePullRequest, blockingLayer } from '@harness/contracts/pull-request'
import type {
  LinkedPullRequest,
  PullRequest,
  PullRequestStatus,
} from '@harness/contracts/pull-request'
import { pullRequestStatus } from '@harness/contracts/pull-request-status'
import type { Scope } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { counted } from '../count-label.ts'
import type { PullRequestAction } from '../pull-request-action.ts'
import { restackLook, stateNames, statusLook } from '../pull-request-label.ts'
import type { Tone } from '../pull-request-label.ts'
import { pullRequestKey } from '../pull-request-state.ts'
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

const needsReply = ({ review, unresolved }: PullRequest) =>
  review === 'ChangesRequested' || unresolved > 0

const reviewFact = (pullRequest: PullRequest): CardFact | undefined => {
  const { review, unresolved } = pullRequest

  const text = [reviewNames[review], unresolved > 0 && counted(unresolved, 'unresolved comment')]
    .filter(Boolean)
    .join(' · ')

  return text === ''
    ? undefined
    : { tone: needsReply(pullRequest) ? 'Waiting' : reviewTones[review], text }
}

const shownBeside: ReadonlySet<PullRequestStatus['kind']> = new Set([
  'Draft',
  'Ready',
  'ChecksFailing',
  'ChecksCancelled',
  'ApprovalNeeded',
])

const leadingFact = (
  pullRequest: PullRequest,
  waiting: string | undefined,
): CardFact | undefined => {
  const status = pullRequestStatus(pullRequest)
  const { tone, text } = statusLook(status)

  switch (status.kind) {
    case 'Conflict':
      return { tone, text: `Conflicts with ${pullRequest.base}` }
    case 'Behind':
      return { tone, text: `Behind ${pullRequest.base}` }
    case 'ChangesRequested':
    case 'Unresolved':
      return reviewFact(pullRequest)
    default:
      return shownBeside.has(status.kind) ? undefined : { tone, text: waiting ?? text }
  }
}

const supportingTexts = (
  pullRequest: PullRequest,
  waiting: string | undefined,
): ReadonlyArray<string> => {
  const { merge, base } = pullRequest
  const blocker = blockingLayer(pullRequest)
  const review = reviewFact(pullRequest)?.text

  return [
    needsReply(pullRequest) && review,
    blocker !== undefined && statusLook({ kind: 'BlockedBelow', blocker: blocker.number }).text,
    merge === 'Behind' && `Behind ${base}`,
    waiting,
    review,
  ].filter((text) => text !== undefined && text !== false)
}

const facts = (linked: LinkedPullRequest, waiting: string | undefined): ReadonlyArray<CardFact> => {
  const { pullRequest, restack } = linked

  if (!activePullRequest(pullRequest)) {
    return []
  }

  const lead = leadingFact(pullRequest, waiting)

  const leading = [restack === null ? undefined : restackLook, lead].filter(
    (fact) => fact !== undefined,
  )

  const texts = new Set(supportingTexts(pullRequest, waiting))

  return [
    ...leading,
    ...[...texts].flatMap((text) =>
      text === lead?.text ? [] : [{ tone: 'Quiet' as const, text }],
    ),
  ]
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

  const failures = view.requests.filter(
    (request) => request.pullRequest === pullRequestKey(pullRequest) && request.status === 'Failed',
  )

  const failed = failures.findLast(({ kind }) => kind !== 'Refresh') ?? failures[0]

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
