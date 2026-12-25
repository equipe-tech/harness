import type { LinkedPullRequest, ThreadEnvironment } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'

import {
  actionLabel,
  primaryPullRequest,
  pullRequestAction,
  secondaryActions,
} from '../pull-request-action.ts'
import type { ActionScope, PullRequestAction } from '../pull-request-action.ts'
import { holdText } from '../pull-request-label.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import { actionMessage, isBusy, requestFor } from '../pull-request-view.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'
import { outbound } from './ExternalLink.ts'
import { clockTime } from './MessageTime.ts'
import { pullRequestCard } from './PullRequestCard.ts'
import { linkForm, linkOpener } from './PullRequestLinkForm.ts'

const actionButton = <M>(h: Html.H<M>, label: string, pending: boolean, message: M | undefined) => {
  const button = h.button
    .key('primary')
    .class(`pull-request-primary ${buttonClass({ size: 'xs' })}`)
    .attrs({ type: 'button', 'aria-busy': `${pending}` })
    .disabled(pending || message === undefined)
    .onMount(
      ReturnFocus({ container: '.pull-request-section', target: '.pull-request-menu-trigger' }),
    )

  return (message === undefined ? button : button.on('click', message)).children(label)
}

const externalControl = <M>(h: Html.H<M>, label: string, href: string) =>
  h.a
    .key('primary')
    .class(`pull-request-primary ${buttonClass({ size: 'xs' })}`)
    .attrs({ ...outbound, href })
    .children(label)

const blockerControl = <M>(
  h: Html.H<M>,
  action: Extract<PullRequestAction, { _tag: 'OpenBlocker' }>,
  primary: LinkedPullRequest,
  actions: PullRequestActions<M>,
) => {
  const thread = primary.layerThreads.find(({ number }) => number === action.number)?.thread

  if (thread !== undefined) {
    return actionButton(h, actionLabel(action), false, actions.pickedThread(thread))
  }

  const layer = primary.pullRequest.stack?.layers.find(({ number }) => number === action.number)

  return layer !== undefined && externalControl(h, actionLabel(action), layer.url)
}

const busyLabels: Partial<Record<PullRequestAction['_tag'], string>> = {
  Ready: 'Marking as ready…',
  Merge: 'Merging…',
}

const requestStatus = (view: PullRequestView, action: PullRequestAction, key: string | null) =>
  key !== null && (action._tag === 'Ready' || action._tag === 'Merge')
    ? requestFor(view, key, action._tag)?.status
    : undefined

const commandControl = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  action: PullRequestAction,
  primary: LinkedPullRequest | undefined,
  actions: PullRequestActions<M>,
) => {
  const key = primary === undefined ? null : pullRequestKey(primary.pullRequest)
  const status = requestStatus(view, action, key)

  const pending =
    isBusy(status) ||
    action._tag === 'Merging' ||
    (action._tag === 'Archive' && view.archiving) ||
    (action._tag === 'Agent' && view.asking(action.action, primary))

  const label = (status === 'Pending' ? busyLabels[action._tag] : undefined) ?? actionLabel(action)

  return actionButton(h, label, pending, actionMessage(view, action, key, actions))
}

const primaryControl = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  scope: ActionScope,
  actions: PullRequestActions<M>,
) => {
  const action = pullRequestAction(scope)

  if (action._tag === 'None' || action._tag === 'Waiting' || !view.live || view.archived) {
    return undefined
  }

  if (action._tag === 'OpenBlocker') {
    return scope.primary && blockerControl(h, action, scope.primary, actions)
  }

  if (action._tag === 'MergeOnGitHub') {
    return externalControl(h, actionLabel(action), action.url)
  }

  return commandControl(h, view, action, scope.primary, actions)
}

export const holdLine = <M>(
  h: Html.H<M>,
  { hold, pullRequests }: ThreadEnvironment,
  actions: PullRequestActions<M>,
) =>
  hold !== null &&
  h.p
    .key('hold')
    .class('environment-note')
    .children(
      holdText(hold, pullRequests[0]?.pullRequest.observedAt, clockTime),
      hold.reason === 'SignedOut' &&
        h.button
          .class(buttonClass({ variant: 'link', size: 'xs' }))
          .attr('type', 'button')
          .on('click', actions.openedConnections)
          .children('Open Settings'),
    )

const emptyLine = <M>(h: Html.H<M>, checked: boolean) =>
  h.p
    .key('empty')
    .class('environment-note')
    .children(checked ? 'No pull request for this branch yet.' : 'Checking pull requests…')

const mergeFailure = <M>(h: Html.H<M>, { merge }: ThreadEnvironment) =>
  merge?.state === 'Failed' &&
  h.p
    .key('merge-failed')
    .class('environment-alert')
    .attr('role', 'alert')
    .children(merge.detail ?? `Could not merge #${merge.number}.`)

const otherCards = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  others: ReadonlyArray<LinkedPullRequest>,
  actions: PullRequestActions<M>,
) =>
  others.length > 0 &&
  h.details
    .key('others')
    .class('environment-disclosure')
    .children(
      h.summary.children(icon(h, 'chevronRight'), h.span.children(`${others.length} more`)),
      others.map((item) => pullRequestCard(h, view, item, [], actions)),
    )

export const offersLink = (view: PullRequestView, { checked, pullRequests }: ThreadEnvironment) =>
  (checked || pullRequests.length > 0) && view.live && !view.archived

const loadedSection = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  environment: ThreadEnvironment,
  actions: PullRequestActions<M>,
) => {
  const linked = environment.pullRequests
  const primary = primaryPullRequest(linked, view.badged)

  const scope: ActionScope = {
    linked,
    primary,
    changes: environment.changes,
    repository: environment.repository,
    merging: environment.merge?.state === 'Running',
  }

  const action = pullRequestAction(scope)

  const others = linked.filter((item) => item !== primary)

  return [
    holdLine(h, environment, actions),
    primary === undefined
      ? emptyLine(h, environment.checked)
      : pullRequestCard(h, view, primary, secondaryActions(scope), actions, {
          waiting: action._tag === 'Waiting' ? action.text : undefined,
          control: primaryControl(h, view, scope, actions),
        }),
    primary === undefined && primaryControl(h, view, scope, actions),
    mergeFailure(h, environment),
    otherCards(h, view, others, actions),
    offersLink(view, environment) && linkForm(h, view, linked.length > 0, actions),
  ]
}

export const loadFailure = <M>(
  h: Html.H<M>,
  { snapshot }: PullRequestView,
  actions: PullRequestActions<M>,
) =>
  snapshot?.status === 'Failed' &&
  h.p
    .key('failed')
    .class('environment-alert')
    .attr('role', 'alert')
    .children(
      snapshot.value === null
        ? 'Could not load pull requests.'
        : 'Could not update pull requests. Showing the last state.',
      h.button
        .class(buttonClass({ variant: 'ghost', size: 'xs' }))
        .attr('type', 'button')
        .on('click', actions.retried)
        .children('Retry'),
    )

const sectionContent = <M>(h: Html.H<M>, view: PullRequestView, actions: PullRequestActions<M>) => {
  const value = view.snapshot?.value
  const failed = view.snapshot?.status === 'Failed'
  const loading = h.p.key('loading').class('environment-note').children('Checking pull requests…')

  return [
    loadFailure(h, view, actions),
    ...(value ? loadedSection(h, view, value, actions) : [!failed && loading]),
  ]
}

const stackPosition = <M>(h: Html.H<M>, { snapshot, badged }: PullRequestView) => {
  const stack = primaryPullRequest(snapshot?.value?.pullRequests ?? [], badged)?.pullRequest.stack

  return (
    !!stack &&
    stack.layers.length > 1 &&
    h.span.class('stack-position').children(`${stack.position} of ${stack.layers.length} in stack`)
  )
}

const sectionHeading = <M>(h: Html.H<M>, view: PullRequestView, actions: PullRequestActions<M>) => {
  const environment = view.snapshot?.value

  return h.div
    .class('environment-heading')
    .children(
      h.h2.children('Pull request', stackPosition(h, view)),
      !!environment &&
        environment.pullRequests.length > 0 &&
        offersLink(view, environment) &&
        linkOpener(h, view, actions),
    )
}

export const pullRequestSection = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  actions: PullRequestActions<M>,
) =>
  h.section
    .class('environment-section pull-request-section')
    .attr('aria-label', 'Pull request')
    .children(
      sectionHeading(h, view, actions),
      sectionContent(h, view, actions),
      h.p
        .key('notice')
        .class('environment-note')
        .attr('role', 'status')
        .children(view.notice ?? ''),
    )
