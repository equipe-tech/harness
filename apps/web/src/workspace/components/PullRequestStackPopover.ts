import type { LinkedPullRequest, PullRequestLayer } from '@harness/contracts/pull-request'
import type { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { layerStatus, stackSummary } from '../pull-request-stack-view.ts'
import { stepControl } from './PullRequestControls.ts'
import { pullRequestState } from './PullRequestMark.ts'

const threadControl = <M>(
  h: Html.H<M>,
  { layerThreads }: LinkedPullRequest,
  layer: PullRequestLayer,
  { base }: PageActions<M>,
) => {
  const thread = layerThreads.find(({ number }) => number === layer.number)?.thread
  const open = layer.state === 'Open' || layer.state === 'Draft'

  const message =
    thread !== undefined
      ? base.pickedThread(thread)
      : base.openedBranch !== false && open && layer.headRepository !== null
        ? base.openedBranch(layer.branch, layer.headRepository)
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

const layerRow = <M>(
  h: Html.H<M>,
  view: PageView,
  layer: PullRequestLayer,
  actions: PageActions<M>,
) => {
  const viewing = layer.number === view.target.number
  const status = layerStatus(view.linked, layer)

  return h.li
    .key(String(layer.number))
    .class('stack-layer')
    .attr('aria-current', viewing ? 'true' : undefined)
    .children(
      h.button
        .class('stack-open')
        .attrs({ type: 'button', title: layer.title })
        .on('click', actions.shown({ ...view.target, number: layer.number }))
        .children(
          pullRequestState(h, layer.state),
          h.span
            .class('stack-text')
            .children(
              h.span.class('stack-title truncate').children(layer.title),
              h.span.class('stack-branch truncate').children(`#${layer.number} · ${layer.branch}`),
            ),
          h.span.class('page-tone').attr('data-tone', status.tone).children(status.text),
        ),
      !viewing && threadControl(h, view.linked, layer, actions),
    )
}

export const stackPopover = <M>(h: Html.H<M>, view: PageView, actions: PageActions<M>) => {
  const { stack } = view.linked.pullRequest

  if (stack === null || stack.layers.length < 2) {
    return undefined
  }

  const summary = stackSummary(view.linked, view.verdict)
  const label = `Stack, ${stack.position} of ${stack.layers.length}`

  return Popover(h, {
    key: 'pull-request-stack',
    props: {
      open: view.page.popover === 'Stack',
      side: 'bottom',
      align: 'end',
      sideOffset: 4,
      collisionPadding: 8,
    },
    onEmit: {
      RequestedOpen: () => actions.popover('Stack'),
      RequestedClose: () => actions.popover(null),
      Settled: () => undefined,
    },
    view: (popover) =>
      h.span.children(
        popover
          .trigger({
            element: h.button
              .class(`stack-chip ${buttonClass({ variant: 'secondary', size: 'xs' })}`)
              .attrs({ type: 'button', 'aria-label': label, title: label }),
          })
          .children(icon(h, 'branch'), `${stack.position}/${stack.layers.length}`),
        popover.portal(h.div.class('usage-portal'))?.children(
          popover.positioner(h.div.class('usage-positioner')).children(
            popover.popup(h.div.class('menu stack-popover')).children(
              h.div
                .class('stack-summary')
                .attr('data-tone', summary.tone)
                .children(
                  h.span
                    .class('page-tone')
                    .attr('data-tone', summary.tone)
                    .children(icon(h, summary.tone === 'Ready' ? 'circleCheck' : 'alert')),
                  h.div.children(
                    popover.title(h.h2).children(summary.title),
                    h.p.class('environment-note').children(summary.note),
                  ),
                ),
              h.ol
                .class('stack-list')
                .attr('aria-label', 'Stack')
                .children(
                  stack.layers.toReversed().map((layer) => layerRow(h, view, layer, actions)),
                  h.li
                    .key('trunk')
                    .class('stack-layer stack-trunk')
                    .children(icon(h, 'branch'), h.span.class('truncate').children(stack.base)),
                ),
              summary.step !== undefined &&
                h.div
                  .class('stack-actions')
                  .children(stepControl(h, view, summary.step, 'xs', actions)),
            ),
          ),
        ),
      ),
  })
}
