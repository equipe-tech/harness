import type { GitHubRemote } from '@harness/contracts/github-links'
import type { ThreadId } from '@harness/contracts/ids'
import { activePullRequest } from '@harness/contracts/pull-request'
import type { LinkedPullRequest, PullRequestLayer } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { gitHubMark, icon } from '#components/Icon'
import type { IconName } from '#components/Icon'

import { outbound } from './ExternalLink.ts'
import { pullRequestState } from './PullRequestMark.ts'

export type StackActions<M> = {
  readonly pickedThread: (id: ThreadId) => M
  readonly openedBranch: ((branch: string, repository: GitHubRemote | null) => M) | false
}

type Mark = { readonly key: string; readonly icon: IconName; readonly label: string }

const layerMarks = (layer: PullRequestLayer): ReadonlyArray<Mark> => {
  if (!activePullRequest(layer)) {
    return []
  }

  const marks: ReadonlyArray<Mark | false> = [
    layer.merge === 'Conflict' && { key: 'Conflict', icon: 'alert', label: 'Has conflicts' },
    layer.checks === 'Failing' && { key: 'Checks', icon: 'remove', label: 'Checks failed' },
    layer.checks === 'Pending' && { key: 'Pending', icon: 'circle', label: 'Checks running' },
    layer.review === 'ChangesRequested' && {
      key: 'Changes',
      icon: 'thought',
      label: 'Changes requested',
    },
    layer.review !== 'ChangesRequested' &&
      layer.unresolved > 0 && { key: 'Unresolved', icon: 'thought', label: 'Unresolved comments' },
  ]

  return marks.filter((mark) => mark !== false)
}

const layerTitle = <M>(
  h: Html.H<M>,
  { number, title }: PullRequestLayer,
  opened: M | undefined,
) => {
  const name = [
    h.span.class('pull-request-number').children(`#${number}`),
    h.span.class('truncate').children(title),
  ]

  return opened === undefined
    ? h.span
        .class('stack-name')
        .attr('title', title)
        .children(...name)
    : h.button
        .class('stack-name')
        .attrs({ type: 'button', title: `Go to the thread of #${number}` })
        .on('click', opened)
        .children(...name)
}

const newThreadButton = <M>(h: Html.H<M>, layer: PullRequestLayer, message: M) =>
  h.button
    .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
    .attrs({
      type: 'button',
      'aria-label': `Open #${layer.number} in a new thread`,
      title: 'Open in a new thread',
    })
    .on('click', message)
    .children(icon(h, 'newChat'))

const layerRole = ({ pullRequest, layerThreads }: LinkedPullRequest, layer: PullRequestLayer) => {
  const current = layer.number === pullRequest.number
  const reachable = activePullRequest(layer) && !current
  const thread = layerThreads.find(({ number }) => number === layer.number)?.thread

  return {
    current,
    owner: reachable ? thread : undefined,
    offered: reachable && thread === undefined,
  }
}

const layerRow = <M>(
  h: Html.H<M>,
  linked: LinkedPullRequest,
  layer: PullRequestLayer,
  actions: StackActions<M>,
) => {
  const { current, owner, offered } = layerRole(linked, layer)

  return h.li
    .key(String(layer.number))
    .class('stack-layer')
    .attr('aria-current', current ? 'true' : undefined)
    .children(
      pullRequestState(h, layer.state),
      h.span.class('visually-hidden').children(`${layer.state}: `),
      layerTitle(h, layer, owner === undefined ? undefined : actions.pickedThread(owner)),
      current && linked.current && h.span.class('stack-current').children('This thread'),
      layerMarks(layer).map((mark) =>
        h.span
          .key(mark.key)
          .class('stack-mark')
          .attrs({ 'data-mark': mark.key, title: mark.label })
          .children(icon(h, mark.icon), h.span.class('visually-hidden').children(mark.label)),
      ),
      offered && layer.headRepository !== null && actions.openedBranch !== false
        ? newThreadButton(h, layer, actions.openedBranch(layer.branch, layer.headRepository))
        : undefined,
      h.a
        .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
        .attrs({
          ...outbound,
          href: layer.url,
          'aria-label': `Open #${layer.number} on GitHub`,
          title: 'Open on GitHub',
        })
        .children(gitHubMark(h)),
    )
}

export const stackList = <M>(h: Html.H<M>, linked: LinkedPullRequest, actions: StackActions<M>) => {
  const { stack } = linked.pullRequest

  return (
    stack !== null &&
    stack.layers.length > 1 &&
    h.ol
      .class('stack-list')
      .attr('aria-label', 'Stack')
      .children(
        stack.layers.toReversed().map((layer) => layerRow(h, linked, layer, actions)),
        h.li
          .key('trunk')
          .class('stack-layer stack-trunk')
          .children(icon(h, 'branch'), h.span.class('truncate').children(stack.base)),
      )
  )
}
