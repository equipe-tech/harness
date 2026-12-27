import type { LinkedPullRequest, PullRequest } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { actionLabel } from '../pull-request-action.ts'
import type { AgentAction, PullRequestAction } from '../pull-request-action.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import { actionMessage, isBusy, requestFor } from '../pull-request-view.ts'
import type { PullRequestActions, PullRequestView } from '../pull-request-view.ts'
import { choiceMenu } from './ChoiceMenu.ts'
import type { Choice } from './ChoiceMenu.ts'

const actionIcons: Partial<Record<AgentAction | PullRequestAction['_tag'], IconName>> = {
  Restack: 'branch',
  Conflicts: 'alert',
  Checks: 'retry',
  Review: 'thought',
  Ready: 'circleCheck',
  Merge: 'pullRequestMerged',
  Update: 'branch',
  Elsewhere: 'newChat',
  Archive: 'archive',
  Push: 'exportFile',
  MergeOnGitHub: 'pullRequestMerged',
  OpenBlocker: 'outgoing',
}

const isPending = (
  view: PullRequestView,
  linked: LinkedPullRequest,
  key: string,
  action: PullRequestAction,
) => {
  switch (action._tag) {
    case 'Agent':
      return view.asking(action.action, linked)
    case 'Archive':
      return view.archiving
    case 'Ready':
    case 'Merge':
      return isBusy(requestFor(view, key, action._tag)?.status)
    default:
      return false
  }
}

const blockerLink = (
  { pullRequest: { stack }, layerThreads }: LinkedPullRequest,
  blocker: number,
) =>
  layerThreads.some(({ number }) => number === blocker)
    ? undefined
    : stack?.layers.find(({ number }) => number === blocker)?.url

const actionChoice = <M>(
  view: PullRequestView,
  linked: LinkedPullRequest,
  action: PullRequestAction,
  actions: PullRequestActions<M>,
): ReadonlyArray<Choice<M>> => {
  const label = actionLabel(action)
  const glyph = actionIcons[action._tag === 'Agent' ? action.action : action._tag]
  const choice = { value: label, label, icon: glyph ?? 'pullRequest' } as const

  if (action._tag === 'MergeOnGitHub') {
    return [{ ...choice, href: action.url }]
  }

  if (action._tag === 'OpenBlocker') {
    const href = blockerLink(linked, action.number)

    return href === undefined ? [] : [{ ...choice, label: `${label} on GitHub`, href }]
  }

  const key = pullRequestKey(linked.pullRequest)
  const message = actionMessage(view, action, key, actions)

  return [
    {
      ...choice,
      message,
      disabled: message === undefined || isPending(view, linked, key, action),
    },
  ]
}

export const menuChoices = <M>(
  view: PullRequestView,
  linked: LinkedPullRequest,
  extra: ReadonlyArray<PullRequestAction>,
  actions: PullRequestActions<M>,
): ReadonlyArray<Choice<M>> => {
  const { pullRequest } = linked
  const { url } = pullRequest
  const key = pullRequestKey(pullRequest)
  const writable = view.live && !view.archived

  return [
    ...(writable ? extra : []).flatMap((action) => actionChoice(view, linked, action, actions)),
    { value: 'github', label: 'Open on GitHub', icon: 'outgoing', href: url },
    {
      value: 'copy',
      label: 'Copy link',
      icon: 'copy',
      message: actions.copiedLink(url),
      disabled: false,
    },
    {
      value: 'refresh',
      label: 'Refresh',
      icon: 'retry',
      message: actions.refreshed(key),
      disabled: !view.live || requestFor(view, key, 'Refresh')?.status === 'Pending',
    },
    {
      value: 'unlink',
      label: 'Unlink',
      icon: 'remove',
      message: actions.unlinked(key),
      disabled: !writable || isBusy(requestFor(view, key, 'Unlink')?.status),
    },
  ]
}

export const pullRequestMenu = <M>(
  h: Html.H<M>,
  view: PullRequestView,
  pullRequest: PullRequest,
  choices: ReadonlyArray<Choice<M>>,
  actions: PullRequestActions<M>,
) => {
  const { number } = pullRequest
  const key = pullRequestKey(pullRequest)

  return choiceMenu(h, {
    key: `pull-request-menu-${key}`,
    open: view.menu === key,
    label: `Pull request #${number} options`,
    title: 'Pull request options',
    look: `pull-request-menu-trigger ${buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true })}`,
    content: icon(h, 'more'),
    choices,
    changed: (open) => actions.changedMenu(key, open),
  })
}
