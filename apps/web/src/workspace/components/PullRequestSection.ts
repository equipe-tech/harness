import type { LinkedPullRequest, ThreadEnvironment } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { describedHint } from '#components/ControlHint'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'
import { ReturnFocus } from '#components/ReturnFocus'

import { foldRows } from '../finished-fold.ts'
import {
  actionLabel,
  fixAction,
  menuActions,
  primaryPullRequest,
  pullRequestAction,
} from '../pull-request-action.ts'
import type { ActionScope, AgentAction, PullRequestAction } from '../pull-request-action.ts'
import { holdText } from '../pull-request-label.ts'
import { listedStatus } from '../pull-request-stack-view.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import { actionMessage, requestFor } from '../pull-request-view.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'
import { finishedToggle } from './ActivityRow.ts'
import { clockTime } from './MessageTime.ts'
import { pullRequestCard, requestFailure } from './PullRequestCard.ts'
import { firstLinkOpener, linkForm, linkOpener } from './PullRequestLinkForm.ts'
import { menuChoices, pullRequestMenu } from './PullRequestMenu.ts'
import { compactRow } from './PullRequestStackList.ts'

const agentButton = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  { primary }: ActionScope,
  action: AgentAction,
  {
    label,
    variant,
    glyph,
  }: {
    readonly label: string
    readonly variant: 'secondary' | 'ghost'
    readonly glyph?: IconName
  },
  actions: PullRequestActions<M>,
) => {
  const key = primary === undefined ? null : pullRequestKey(primary.pullRequest)
  const request = { _tag: 'Agent' as const, action }
  const message = actionMessage(view, request, key, actions)
  const pending = view.asking(action, primary)
  const hint = actionLabel(request)

  const button = h.button
    .key('primary')
    .class(`pull-request-primary ${buttonClass({ variant, size: 'xs' })}`)
    .attrs({
      type: 'button',
      ...describedHint(hint === label ? undefined : hint),
      'aria-busy': `${pending}`,
    })
    .disabled(pending || message === undefined)
    .onMount(
      ReturnFocus({ container: '.pull-request-section', target: '.pull-request-menu-trigger' }),
    )

  return (message === undefined ? button : button.on('click', message)).children(
    glyph !== undefined && icon(h, glyph),
    label,
  )
}

const fixControl = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  scope: ActionScope,
  actions: PullRequestActions<M>,
) => {
  const fix = fixAction(scope)

  return (
    fix !== undefined &&
    view.live &&
    !view.archived &&
    agentButton(
      h,
      view,
      scope,
      fix.action,
      { label: 'Fix', variant: 'ghost', glyph: 'wrench' },
      actions,
    )
  )
}

const createControl = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  scope: ActionScope,
  actions: PullRequestActions<M>,
) => {
  const action = pullRequestAction(scope)

  return (
    action._tag === 'Agent' &&
    view.live &&
    !view.archived &&
    agentButton(
      h,
      view,
      scope,
      action.action,
      { label: actionLabel(action), variant: 'secondary' },
      actions,
    )
  )
}

const progressText = (
  view: PullRequestView,
  action: PullRequestAction,
  primary: LinkedPullRequest,
) => {
  const key = pullRequestKey(primary.pullRequest)

  if (action._tag === 'Merging' || requestFor(view, key, 'Merge')?.status === 'Pending') {
    return 'Merging…'
  }

  if (requestFor(view, key, 'Ready')?.status === 'Pending') {
    return 'Marking as ready…'
  }

  return action._tag === 'Waiting' ? action.text : undefined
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
      actions.openedGitHub !== false &&
        (hold.reason === 'SignedOut' || hold.reason === 'MissingCli') &&
        h.button
          .class(buttonClass({ variant: 'link', size: 'xs' }))
          .attr('type', 'button')
          .on('click', actions.openedGitHub)
          .children('Open Settings'),
    )

export const noticeLine = <M>(h: Html.H<M>, notice: string | undefined) =>
  h.p
    .key('notice')
    .class('environment-note')
    .attr('role', 'status')
    .children(notice ?? '')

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

const otherRow = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  linked: LinkedPullRequest,
  actions: PullRequestActions<M>,
) => {
  const { pullRequest } = linked
  const status = listedStatus(linked, pullRequest, pullRequest)

  return h.li
    .key(pullRequestKey(pullRequest))
    .on('focusin', actions.focusedOther(pullRequestKey(pullRequest)))
    .children(
      h.div
        .class('pull-request-other')
        .children(
          compactRow(h, pullRequest, pullRequest, status, actions),
          pullRequestMenu(h, view, pullRequest, menuChoices(view, linked, [], actions), actions),
        ),
      requestFailure(h, view, pullRequest),
    )
}

const otherPullRequests = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  others: ReadonlyArray<LinkedPullRequest>,
  actions: PullRequestActions<M>,
) => {
  const { shown, folded } = foldRows(
    others,
    view.expanded,
    ({ pullRequest }) => pullRequestKey(pullRequest) === view.focusedRow,
  )

  return (
    others.length > 0 &&
    h.div
      .key('others')
      .children(
        h.ul.attr('role', 'list').children(shown.map((item) => otherRow(h, view, item, actions))),
        finishedToggle(h, folded, view.expanded, actions.toggledOthers),
      )
  )
}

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
  const linkable = offersLink(view, environment)

  return [
    holdLine(h, environment, actions),
    primary === undefined
      ? emptyLine(h, environment.checked)
      : pullRequestCard(h, view, primary, menuActions(scope), actions, {
          waiting: progressText(view, action, primary),
          control: fixControl(h, view, scope, actions),
        }),
    primary === undefined &&
      h.div
        .key('actions')
        .class('pull-request-actions')
        .children(
          createControl(h, view, scope, actions),
          linkable && linked.length === 0 && firstLinkOpener(h, view, actions),
        ),
    mergeFailure(h, environment),
    otherPullRequests(h, view, others, actions),
    linkable && linkForm(h, view, actions),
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
      noticeLine(h, view.notice),
    )
