import type {
  LinkedPullRequest,
  PullRequestLayer,
  PullRequestStack,
} from '@harness/contracts/pull-request'
import type { Scope } from 'effect'
import type { View } from 'effect/ui'
import type { Html } from 'effect/ui/html'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import { ListedRow } from '../pull-request-page-fields.ts'
import { layerStatus } from '../pull-request-stack-view.ts'
import { pullRequestKey } from '../pull-request-state.ts'
import { titleParts } from '../pull-request-title.ts'
import type { PullRequestActions } from '../pull-request-view.ts'
import { pullRequestState, pullRequestTitle } from './PullRequestMark.ts'

const threadControl = <M>(
  h: Html.H<M>,
  { layerThreads }: LinkedPullRequest,
  layer: PullRequestLayer,
  actions: PullRequestActions<M>,
) => {
  const thread = layerThreads.find(({ number }) => number === layer.number)?.thread
  const open = layer.state === 'Open' || layer.state === 'Draft'

  const message =
    thread !== undefined
      ? actions.pickedThread(thread)
      : actions.openedBranch !== false && open && layer.headRepository !== null
        ? actions.openedBranch(layer.branch, layer.headRepository)
        : undefined

  const label =
    thread === undefined
      ? `Open #${layer.number} in a new thread`
      : `Go to the thread of #${layer.number}`

  return (
    message !== undefined &&
    h.button
      .class(buttonClass({ variant: 'ghost', size: 'xs', iconOnly: true }))
      .attrs({ type: 'button', 'aria-label': label, title: label })
      .on('click', message)
      .children(icon(h, thread === undefined ? 'newChat' : 'delegate'))
  )
}

type LayerLook = {
  readonly current: boolean
  readonly status: ReturnType<typeof layerStatus>
  readonly opened?: boolean
}

export const layerRow = <M>(
  h: Html.H<M>,
  linked: LinkedPullRequest,
  layer: PullRequestLayer,
  { current, status, opened }: LayerLook,
  actions: PullRequestActions<M>,
) => {
  const { owner, name } = linked.pullRequest
  const button = opened === true ? h.button.ref(ListedRow) : h.button

  return h.li
    .key(pullRequestKey({ owner, name, number: layer.number }))
    .class('stack-layer')
    .attr('aria-current', current ? 'true' : undefined)
    .children(
      button
        .class('stack-open')
        .attrs({ type: 'button', title: layer.title })
        .on('click', actions.opened({ owner, name, number: layer.number }))
        .children(
          pullRequestState(h, status.mark),
          h.span
            .class('stack-text')
            .children(
              h.span.class('stack-title truncate').children(pullRequestTitle(h, layer.title)),
              h.span.class('stack-branch truncate').children(`#${layer.number} · ${layer.branch}`),
            ),
          h.span.class('page-tone').attr('data-tone', status.tone).children(status.text),
        ),
      !current && threadControl(h, linked, layer, actions),
    )
}

const viewingLook = (linked: LinkedPullRequest, layer: PullRequestLayer): LayerLook => ({
  current: layer.number === linked.pullRequest.number,
  status: layerStatus(linked, layer),
})

export const stackList = <M>(
  h: Html.H<M>,
  linked: LinkedPullRequest,
  { layers, base }: Pick<PullRequestStack, 'layers' | 'base'>,
  actions: PullRequestActions<M>,
  look = viewingLook,
) =>
  h.ol
    .class('stack-list')
    .attr('aria-label', 'Stack')
    .children(
      layers.toReversed().map((layer) => layerRow(h, linked, layer, look(linked, layer), actions)),
      h.li
        .key('trunk')
        .class('stack-layer stack-trunk')
        .children(icon(h, 'branch'), h.span.class('truncate').children(base)),
    )

export const compactRow = <M>(
  h: Html.H<M>,
  { owner, name }: Pick<LinkedPullRequest['pullRequest'], 'owner' | 'name'>,
  layer: PullRequestLayer,
  { tone, text, mark }: ReturnType<typeof layerStatus>,
  actions: PullRequestActions<M>,
) =>
  h.button
    .class('rail-open')
    .attrs({ type: 'button', title: `${layer.title}\n${layer.branch}` })
    .on('click', actions.opened({ owner, name, number: layer.number }))
    .children(
      pullRequestState(h, mark),
      h.span.class('pull-request-number').children(`#${layer.number}`),
      h.span.class('rail-title truncate').children(titleParts(layer.title).rest),
      h.span
        .class('page-tone')
        .attr('data-tone', tone === 'Failed' ? tone : 'Quiet')
        .children(text),
    )

const railRow = <M>(
  h: Html.H<M>,
  linked: LinkedPullRequest,
  layer: PullRequestLayer,
  actions: PullRequestActions<M>,
) =>
  h.li
    .key(String(layer.number))
    .class('rail-layer')
    .children(
      compactRow(h, linked.pullRequest, layer, layerStatus(linked, layer), actions),
      threadControl(h, linked, layer, actions),
    )

export const stackRail = <M>(
  h: Html.H<M>,
  linked: LinkedPullRequest,
  { layers, base }: PullRequestStack,
  current: View.Input<M, Scope.Scope>,
  actions: PullRequestActions<M>,
) =>
  h.ol
    .class('stack-rail')
    .attr('aria-label', 'Stack')
    .children(
      layers
        .toReversed()
        .map((layer) =>
          layer.number === linked.pullRequest.number
            ? h.li
                .key(String(layer.number))
                .class('rail-layer rail-current')
                .attr('aria-current', 'true')
                .children(current)
            : railRow(h, linked, layer, actions),
        ),
      h.li
        .key('trunk')
        .class('rail-trunk')
        .children(icon(h, 'branch'), h.span.class('truncate').children(base)),
    )
