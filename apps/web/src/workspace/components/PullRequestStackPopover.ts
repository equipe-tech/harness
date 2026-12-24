import type { Html } from 'effect/ui/html'
import { Popover } from 'effect/ui/kit'

import { buttonClass } from '#components/Button'
import { icon } from '#components/Icon'

import type { PageActions, PageView } from '../pull-request-page-view.ts'
import { stackSummary } from '../pull-request-stack-view.ts'
import { stepControl } from './PullRequestControls.ts'
import { stackList } from './PullRequestStackList.ts'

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
          .children(icon(h, 'stack'), `${stack.position}/${stack.layers.length}`),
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
              stackList(h, view.linked, stack, actions.base),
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
